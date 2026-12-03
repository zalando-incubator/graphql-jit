import { genFn } from "./generate.js";
import {
  GraphQLBoolean,
  GraphQLError,
  GraphQLFloat,
  GraphQLID,
  type GraphQLInputType,
  GraphQLInt,
  GraphQLSchema,
  GraphQLString,
  isEnumType,
  isInputType,
  isListType,
  isNonNullType,
  isScalarType,
  print,
  type OperationDefinitionNode,
  type SourceLocation,
  typeFromAST,
  valueFromAST,
  type VariableDefinitionNode
} from "graphql";
import { addPath, computeLocations, type ObjectPath } from "./ast.js";
import { compileInputValue } from "./compile-input.js";
import { GraphQLError as GraphQLJITError } from "./error.js";
import {
  coerceInputValue,
  getDefaultValue,
  hasDefaultValue
} from "./compat.js";
import createInspect from "./inspect.js";
import { assertValidName } from "./validation.js";
import {
  appendSourceURL,
  createGeneratedSourceName,
  formatDebugSource,
  type CompilerDebugOptions
} from "./debug.js";

const inspect = createInspect();

interface FailedVariableCoercion {
  errors: ReadonlyArray<GraphQLError>;
}

interface VariableValues {
  coerced: { [key: string]: any };
}

export type CoercedVariableValues = FailedVariableCoercion | VariableValues;

export function failToParseVariables(x: any): x is FailedVariableCoercion {
  return x.errors;
}

interface CompilationContext {
  inputPath: ObjectPath;
  responsePath: ObjectPath;
  errorPath?: ObjectPath;
  depth: number;
  counter: { value: number };
  varDefNode: VariableDefinitionNode;
  dependencies: Map<string, unknown>;
  errorMessage?: string;
}

interface VariableCompilationDebugOptions {
  compilerOptions: CompilerDebugOptions;
  operation: OperationDefinitionNode;
}

function createSubCompilationContext(
  context: CompilationContext
): CompilationContext {
  return { ...context };
}
export function compileVariableParsing(
  schema: GraphQLSchema,
  varDefNodes: ReadonlyArray<VariableDefinitionNode>,
  debug?: VariableCompilationDebugOptions
): (inputs: { [key: string]: any }) => CoercedVariableValues {
  const errors = [];
  const coercedValues: { [key: string]: any } = Object.create(null);

  let mainBody = "";
  const dependencies = new Map();
  const counter = { value: 0 };
  for (const varDefNode of varDefNodes) {
    const context: CompilationContext = {
      varDefNode,
      depth: 0,
      counter,
      inputPath: addPath(undefined, "input"),
      responsePath: addPath(undefined, "coerced"),
      dependencies
    };
    const varName = varDefNode.variable.name.value;
    assertValidName(varName, "variable name");
    const varType = typeFromAST(schema, varDefNode.type as any);
    if (!varType || !isInputType(varType)) {
      // Must use input types for variables. This should be caught during
      // validation, however is checked again here for safety.
      errors.push(
        new (GraphQLJITError as any)(
          `Variable "$${varName}" expected value of type ` +
            `"${
              varType || print(varDefNode.type)
            }" which cannot be used as an input type.`,
          computeLocations([varDefNode.type])
        )
      );
      continue;
    }

    // Ensure a constant shape of the input map
    coercedValues[varName] = undefined;
    const hasValueName = hasValue(addPath(context.inputPath, varName));
    mainBody += `const ${hasValueName} = Object.prototype.hasOwnProperty.call(${getObjectPath(
      context.inputPath
    )}, "${varName}");\n`;
    // A name that is an Object.prototype member is read from a holder without
    // a prototype, so an omitted variable is not read from Object.prototype.
    const isPrototypeMember = varName in Object.prototype;
    if (isPrototypeMember) {
      const holder = `__input${varDefNodes.indexOf(varDefNode)}`;
      mainBody += `const ${holder} = Object.create(null);
        if (${hasValueName}) { ${holder}["${varName}"] = input["${varName}"]; }\n`;
      context.inputPath = addPath(undefined, holder);
    }
    context.inputPath = addPath(context.inputPath, varName);
    // Assigning "__proto__" would set the prototype of `coerced`, so that
    // variable is coerced into a holder and defined as an own property.
    const output =
      varName === "__proto__"
        ? `__coerced${varDefNodes.indexOf(varDefNode)}`
        : undefined;
    if (output) {
      mainBody += `const ${output} = Object.create(null);\n`;
      context.responsePath = addPath(undefined, output);
    }
    context.responsePath = addPath(context.responsePath, varName);
    mainBody += generateInput(
      context,
      varType,
      varName,
      hasValueName,
      valueFromAST(varDefNode.defaultValue, varType),
      false
    );
    if (output) {
      mainBody += `if (Object.prototype.hasOwnProperty.call(${output}, "${varName}")) {
        Object.defineProperty(coerced, "${varName}", { value: ${output}["${varName}"], writable: true, enumerable: true, configurable: true });
      }\n`;
    }
  }

  if (errors.length > 0) {
    throw errors;
  }

  const gen = genFn();
  gen(`function getVariables(input) {
      const errors = [];
      const coerced = ${JSON.stringify(coercedValues)}
      ${mainBody}
      if (errors.length > 0) {
        return {errors, coerced: undefined};
      }
      return {errors: undefined, coerced};
    }
  `);

  const functionExpression = gen.toString();
  const functionBody = debug
    ? "return " +
      formatDebugSource(
        functionExpression,
        debug.compilerOptions.formatSourceCode
      )
    : `
    return ${functionExpression}`;
  const generatedSource = debug
    ? appendSourceURL(
        functionBody,
        createGeneratedSourceName(
          debug.operation.name?.value,
          debug.compilerOptions,
          "variables"
        )
      )
    : functionBody;

  // eslint-disable-next-line
  return Function.apply(
    null,
    ["GraphQLJITError", "inspect"]
      .concat(Array.from(dependencies.keys()))
      .concat(generatedSource)
  ).apply(
    null,
    [GraphQLJITError, inspect].concat(Array.from(dependencies.values()))
  );
}

// Int Scalars represent 32 bits
// https://graphql.github.io/graphql-spec/June2018/#sec-Int
const MAX_32BIT_INT = 2147483647;
const MIN_32BIT_INT = -2147483648;

/**
 * Default values are internal values, so a custom scalar may use bigints,
 * dates or other values that cannot be written into source. Containers are
 * emitted inline, so every execution gets fresh ones, and opaque values are
 * bound as compiler dependencies.
 */
function compileDefault(
  context: CompilationContext,
  type: GraphQLInputType,
  defaultValue: unknown
): string {
  return compileInputValue(defaultValue, type, (value) => {
    const name = `__default${context.dependencies.size}`;
    context.dependencies.set(name, value);
    return name;
  });
}

function generateInput(
  context: CompilationContext,
  varType: GraphQLInputType,
  varName: string,
  hasValueName: string,
  defaultValue: unknown | undefined,
  wrapInList: boolean
) {
  const declaredType = varType;
  const currentOutput = getObjectPath(context.responsePath);
  const currentInput = getObjectPath(context.inputPath);
  const errorLocation = printErrorLocation(
    computeLocations([context.varDefNode])
  );

  const gen = genFn();
  gen(`if (${currentInput} == null) {`);

  if (isNonNullType(varType)) {
    let nonNullMessage;
    let omittedMessage;
    if (context.errorMessage) {
      const objectPath = printObjectPath(
        context.errorPath || context.responsePath
      );
      nonNullMessage = `${context.errorMessage} + \`Expected non-nullable type ${varType} not to be null at ${objectPath}.\``;
      omittedMessage = `${context.errorMessage} + \`Field ${objectPath} of required type ${varType} was not provided.\``;
    } else {
      nonNullMessage = `'Variable "$${varName}" of non-null type "${varType}" must not be null.'`;
      omittedMessage = `'Variable "$${varName}" of required type "${varType}" was not provided.'`;
    }
    varType = varType.ofType;
    if (defaultValue !== undefined) {
      // A non-null input with a default is not required; only an explicit
      // null is an error.
      gen(`
        if (${currentOutput} == null) {
          if (${hasValueName}) {
            errors.push(new GraphQLJITError(${nonNullMessage}, ${errorLocation}));
          } else {
            ${currentOutput} = ${compileDefault(
              context,
              declaredType,
              defaultValue
            )};
          }
        }
      `);
    } else {
      gen(`
        if (${currentOutput} == null) {
          errors.push(new GraphQLJITError(${hasValueName} ? ${nonNullMessage} : ${omittedMessage}, ${errorLocation}));
        }
      `);
    }
  } else {
    gen(`
      if (${hasValueName}) { ${currentOutput} = null; }
    `);
    if (defaultValue !== undefined) {
      gen(
        `else { ${currentOutput} = ${compileDefault(
          context,
          declaredType,
          defaultValue
        )}; }`
      );
    }
  }
  gen(`} else {`);
  if (isScalarType(varType)) {
    switch (varType.name) {
      case GraphQLID.name:
        gen(`
          if (typeof ${currentInput} === "string") {
            ${currentOutput} = ${currentInput};
          } else if (Number.isInteger(${currentInput})) {
            ${currentOutput} = ${currentInput}.toString();
          } else {
            errors.push(new GraphQLJITError('Variable "$${varName}" got invalid value ' +
              inspect(${currentInput}) + "; " +
              'Expected type ${varType.name}; ' +
              '${varType.name} cannot represent value: ' +
              inspect(${currentInput}), ${errorLocation})
            );
          }
        `);
        break;
      case GraphQLString.name:
        gen(`
          if (typeof ${currentInput} === "string") {
              ${currentOutput} = ${currentInput};
          } else {
            errors.push(new GraphQLJITError('Variable "$${varName}" got invalid value ' +
              inspect(${currentInput}) + "; " +
              'Expected type ${varType.name}; ' +
              '${varType.name} cannot represent a non string value: ' +
              inspect(${currentInput}), ${errorLocation})
            );
          }
        `);
        break;
      case GraphQLBoolean.name:
        gen(`
        if (typeof ${currentInput} === "boolean") {
            ${currentOutput} = ${currentInput};
        } else {
          errors.push(new GraphQLJITError('Variable "$${varName}" got invalid value ' +
          inspect(${currentInput}) + "; " +
          'Expected type ${varType.name}; ' +
          '${varType.name} cannot represent a non boolean value: ' +
          inspect(${currentInput}), ${errorLocation}));
        }
        `);
        break;
      case GraphQLInt.name:
        gen(`
        if (Number.isInteger(${currentInput})) {
          if (${currentInput} > ${MAX_32BIT_INT} || ${currentInput} < ${MIN_32BIT_INT}) {
            errors.push(new GraphQLJITError('Variable "$${varName}" got invalid value ' +
            inspect(${currentInput}) + "; " +
            'Expected type ${varType.name}; ' +
            '${varType.name} cannot represent non 32-bit signed integer value: ' +
            inspect(${currentInput}), ${errorLocation}));
          } else {
            ${currentOutput} = ${currentInput};
          }
        } else {
          errors.push(new GraphQLJITError('Variable "$${varName}" got invalid value ' +
            inspect(${currentInput}) + "; " +
            'Expected type ${varType.name}; ' +
            '${varType.name} cannot represent non-integer value: ' +
            inspect(${currentInput}), ${errorLocation})
          );
        }
        `);
        break;
      case GraphQLFloat.name:
        gen(`
        if (Number.isFinite(${currentInput})) {
            ${currentOutput} = ${currentInput};
        } else {
          errors.push(new GraphQLJITError('Variable "$${varName}" got invalid value ' +
            inspect(${currentInput}) + "; " +
            'Expected type ${varType.name}; ' +
            '${varType.name} cannot represent non numeric value: ' +
            inspect(${currentInput}), ${errorLocation})
          );
        }
        `);
        break;
      default:
        context.dependencies.set(
          `${varType.name}parseValue`,
          (value: unknown) => coerceInputValue(varType, value)
        );
        gen(`
          try {
            const parseResult = ${varType.name}parseValue(${currentInput});
            if (parseResult === undefined || parseResult !== parseResult) {
              errors.push(new GraphQLJITError('Variable "$${varName}" got invalid value ' +
              inspect(${currentInput}) + "; " +
              'Expected type ${varType.name}.', ${errorLocation}));
            }
            ${currentOutput} = parseResult;
          } catch (error) {
            errors.push(new GraphQLJITError('Variable "$${varName}" got invalid value ' +
              inspect(${currentInput}) + "; " +
              'Expected type ${varType.name}.', ${errorLocation}, undefined, error)
            );
          }
        `);
    }
  } else if (isEnumType(varType)) {
    context.dependencies.set(
      `${varType.name}getValue`,
      varType.getValue.bind(varType)
    );
    gen(`
      if (typeof ${currentInput} === "string") {
        const enumValue = ${varType.name}getValue(${currentInput});
        if (enumValue) {
          ${currentOutput} = enumValue.value;
        } else {
          errors.push(
            new GraphQLJITError('Variable "$${varName}" got invalid value ' +
            inspect(${currentInput}) + "; " +
            'Expected type ${varType.name}.', ${errorLocation})
          );
        }
      } else {
        errors.push(
          new GraphQLJITError('Variable "$${varName}" got invalid value ' +
          inspect(${currentInput}) + "; " +
          'Expected type ${varType.name}.', ${errorLocation})
        );
      }
      `);
  } else if (isListType(varType)) {
    context.errorMessage = `'Variable "$${varName}" got invalid value ' + inspect(${currentInput}) + '; '`;
    const id = context.counter.value++;
    const isArr = `__isArr${id}`;
    const src = `__src${id}`;
    const index = `idx${id}`;
    const item = `__item${id}`;
    const list = `__list${id}`;
    const inner = isNonNullType(varType.ofType)
      ? varType.ofType.ofType
      : varType.ofType;
    const isLeaf = isScalarType(inner) || isEnumType(inner);
    // The error path of an item is the path of its list plus its index. It is
    // kept in one variable per list level, so that the generated code does not
    // repeat the paths of all enclosing lists.
    const parentErrorPath = printObjectPath(
      context.errorPath || context.responsePath
    ).slice("value".length);
    const errorPathExpr = `(\`${parentErrorPath}\` + (${isArr} ? "[" + ${index} + "]" : ""))`;
    const hasValueExpr = `(${isArr} ? ${item} !== undefined : ${hasValueName})`;
    const errorPath = isLeaf ? errorPathExpr : `__errorPath${id}`;
    const itemHasValue = isLeaf ? hasValueExpr : `__itemHasValue${id}`;

    const subContext = createSubCompilationContext(context);
    subContext.inputPath = addPath(undefined, item);
    subContext.responsePath = addPath(
      addPath(undefined, list),
      index,
      "variable"
    );
    subContext.errorPath = addPath(
      addPath(addPath(undefined, "coerced"), varName),
      errorPath,
      "meta"
    );
    subContext.depth++;
    const itemBody = generateInput(
      subContext,
      varType.ofType,
      varName,
      itemHasValue,
      undefined,
      false
    );
    gen(`
      const ${isArr} = Array.isArray(${currentInput});
      const ${src} = ${isArr} ? ${currentInput} : [${currentInput}];
      const ${list} = [];
      for (let ${index} = 0; ${index} < ${src}.length; ++${index}) {
        const ${item} = ${src}[${index}];
        ${
          !isLeaf
            ? `const ${errorPath} = ${errorPathExpr};
               const ${itemHasValue} = ${hasValueExpr};`
            : ""
        }
        ${itemBody}
      }
      ${currentOutput} = ${list};
    `);
  } else if (isInputType(varType)) {
    gen(`
      if (typeof ${currentInput} !== 'object') {
        errors.push(new GraphQLJITError('Variable "$${varName}" got invalid value ' +
        inspect(${currentInput}) + "; " +
        'Expected type ${varType.name} to be an object.', ${errorLocation}));
      } else {
        ${currentOutput} = {};
    `);
    const fields = varType.getFields();
    const allowedFields = [];
    for (const field of Object.values(fields)) {
      const subContext = createSubCompilationContext(context);
      allowedFields.push(field.name);
      const hasValueName = hasValue(addPath(subContext.inputPath, field.name));
      gen(`
        const ${hasValueName} = Object.prototype.hasOwnProperty.call(
          ${getObjectPath(subContext.inputPath)}, "${field.name}"
        );
      `);
      subContext.inputPath = addPath(subContext.inputPath, field.name);
      subContext.responsePath = addPath(subContext.responsePath, field.name);
      if (subContext.errorPath) {
        subContext.errorPath = addPath(subContext.errorPath, field.name);
      }
      subContext.errorMessage = `'Variable "$${varName}" got invalid value ' + inspect(${currentInput}) + '; '`;
      gen(`
        ${generateInput(
          subContext,
          field.type,
          field.name,
          hasValueName,
          hasDefaultValue(field) ? getDefaultValue(field) : undefined,
          false
        )}
      `);
    }

    gen(`
      const allowedFields = ${JSON.stringify(allowedFields)};
      for (const fieldName of Object.keys(${currentInput})) {
        if (!allowedFields.includes(fieldName)) {
          errors.push(new GraphQLJITError('Variable "$${varName}" got invalid value ' +
            inspect(${currentInput}) + "; " +
            'Field "' + fieldName + '" is not defined by type ${
              varType.name
            }.', ${errorLocation}));
          break;
        }
      }
    }`);
  } else {
    /* istanbul ignore next line */
    throw new Error(`unknown type: ${varType}`);
  }
  if (wrapInList) {
    gen(`${currentOutput} = [${currentOutput}];`);
  }
  gen(`}`);
  return gen.toString();
}

function hasValue(path: ObjectPath) {
  const flattened = [];
  let curr: ObjectPath | undefined = path;
  while (curr) {
    flattened.push(curr.key);
    curr = curr.prev;
  }
  return `hasValue${flattened.join("_")}`;
}

function printErrorLocation(location: SourceLocation[]) {
  return JSON.stringify(location);
}

function getObjectPath(path: ObjectPath): string {
  const flattened = [];
  let curr: ObjectPath | undefined = path;
  while (curr) {
    flattened.unshift({ key: curr.key, type: curr.type });
    curr = curr.prev;
  }
  let name = flattened[0].key;
  for (let i = 1; i < flattened.length; ++i) {
    name +=
      flattened[i].type === "literal"
        ? `["${flattened[i].key}"]`
        : `[${flattened[i].key}]`;
  }
  return name;
}

function printObjectPath(path: ObjectPath) {
  const flattened = [];
  let curr: ObjectPath | undefined = path;
  while (curr) {
    flattened.unshift({ key: curr.key, type: curr.type });
    curr = curr.prev;
  }
  const initialIndex = Math.min(flattened.length - 1, 1);
  let name = "value";
  for (let i = initialIndex + 1; i < flattened.length; ++i) {
    name +=
      flattened[i].type === "literal"
        ? `.${flattened[i].key}`
        : flattened[i].type === "meta"
        ? `$\{${flattened[i].key}}`
        : `[$\{${flattened[i].key}}]`;
  }
  return name;
}
