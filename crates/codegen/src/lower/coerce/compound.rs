use super::{ERRORS, LOC, Lowerer, PATH, Present, Site, VALUE};
use crate::wire::{InputLayer, InputObject, VariableDefinition};
use graphql_jit_js_ast::{Binary, Name, Stmt};

impl<'a> Lowerer<'a> {
    pub(super) fn variable(
        &mut self,
        id: usize,
        variable: &'a VariableDefinition<'a>,
        init: &mut Vec<Stmt>,
        body: &mut Vec<Stmt>,
    ) {
        let js = &self.js;
        let input = js.id("input");
        let result = js.id("coerced");
        let key = js.str(variable.name);
        let value = Name::numbered("variable", id);
        let path = Name::numbered("path", id);
        let loc = Name::numbered("loc", id);
        init.push(js.const_stmt(path, self.path(js.undefined(), key)));
        init.push(
            js.const_stmt(
                loc,
                js.array(
                    variable
                        .at
                        .iter()
                        .map(|at| {
                            Some(js.object(vec![
                                js.named_property("line", js.int(at.line as usize)),
                                js.named_property("column", js.int(at.column as usize)),
                            ]))
                        })
                        .collect(),
                ),
            ),
        );
        body.push(js.let_stmt(value, js.index(input, key)));
        if id == 0 {
            let object = js.id("Object");
            let proto = js.id("inputProto");
            body.push(js.const_stmt(
                Name::fixed("inputProto"),
                js.call(js.member(object, "getPrototypeOf"), [input]),
            ));
            body.push(js.const_stmt(
                Name::fixed("inherits"),
                js.binary(
                    Binary::And,
                    js.binary(
                        Binary::StrictNotEqual,
                        proto,
                        js.member(object, "prototype"),
                    ),
                    js.binary(Binary::StrictNotEqual, proto, js.null()),
                ),
            ));
        }
        let owns = self.has_own(input, key);
        let mut defined = js.binary(Binary::StrictNotEqual, js.name(value), js.undefined());
        if !variable.own_key_only {
            defined = js.binary(Binary::And, defined, js.id("inherits"));
        }
        body.push(js.if_stmt(
            js.binary(Binary::And, defined, js.not(owns)),
            vec![self.set(js.name(value), js.undefined())],
            vec![],
        ));
        let proto_key = variable.name == "__proto__";
        let unset = Name::numbered("unset", id);
        let proto_value = Name::numbered("protoValue", id);
        let target = if proto_key {
            init.push(js.const_stmt(unset, js.object(vec![])));
            body.push(js.let_stmt(proto_value, js.name(unset)));
            js.name(proto_value)
        } else {
            js.index(result, key)
        };
        let site = Site {
            value: js.name(value),
            target,
            path: js.name(path),
            has_value: owns,
            variable_input: Some(input),
            loc: js.name(loc),
            parent: None,
        };
        body.push(self.lower_input(&variable.input, site));
        if proto_key {
            let js = &self.js;
            body.push(js.if_stmt(
                js.binary(Binary::StrictNotEqual, target, js.name(unset)),
                vec![js.expr_stmt(self.runtime("defineKey", vec![result, key, target]))],
                vec![],
            ));
        }
    }

    pub(super) fn object(&mut self, id: usize, object: &'a InputObject<'a>, init: &mut Vec<Stmt>) {
        let js = &self.js;
        let known = Name::numbered("known", id);
        let mut keys = vec![js.named_property("__proto__", js.null())];
        keys.extend(
            object
                .fields
                .iter()
                .map(|(key, _)| js.computed_property(js.str(*key), js.boolean(true))),
        );
        init.push(js.const_stmt(known, js.object(keys)));
        let value = js.name(VALUE);
        let out = js.id("out");
        let mut body = vec![
            js.if_stmt(
                js.binary(
                    Binary::Or,
                    js.binary(
                        Binary::StrictNotEqual,
                        js.typeof_expr(value),
                        js.str("object"),
                    ),
                    self.is_array(value),
                ),
                vec![
                    self.report(
                        "invalid",
                        js.name(LOC),
                        js.name(PATH),
                        [
                            value,
                            js.str(format!("Expected type {} to be an object.", object.name)),
                        ],
                    ),
                    js.return_stmt(js.null()),
                ],
                vec![],
            ),
            js.const_stmt(Name::fixed("out"), js.object(vec![])),
        ];
        for (index, (field, plan)) in object.fields.iter().enumerate() {
            let js = &self.js;
            let local = Name::numbered("field", index);
            let key = js.str(*field);
            body.push(js.const_stmt(local, js.index(value, key)));
            let site = Site {
                value: js.name(local),
                target: js.index(out, key),
                path: self.path(js.name(PATH), key),
                has_value: js.binary(Binary::StrictNotEqual, js.name(local), js.undefined()),
                loc: js.name(LOC),
                variable_input: None,
                parent: Some(value),
            };
            body.push(self.lower_input(plan, site));
        }
        let js = &self.js;
        let unknown = js.id("unknown");
        body.push(js.const_stmt(
            Name::fixed("unknown"),
            self.runtime("unknownKey", vec![value, js.name(known), js.id("hasOwn")]),
        ));
        body.push(js.if_stmt(
            js.binary(Binary::StrictNotEqual, unknown, js.undefined()),
            vec![self.report(
                "undefinedField",
                js.name(LOC),
                js.name(PATH),
                [value, unknown, js.str(object.name)],
            )],
            vec![],
        ));
        if object.one_of {
            body.push(js.if_stmt(
                js.not(self.runtime("validOneOf", vec![value, out])),
                vec![self.report("invalid", js.name(LOC), js.name(PATH), [
                    value, js.str(format!("Within OneOf Input Object type \"{}\", exactly one field must be specified, and the value for that field must be non-null.", object.name)),
                ])],
                vec![],
            ));
        }
        body.push(js.return_stmt(out));
        init.push(js.function_decl(
            Name::numbered("object", id),
            vec![VALUE, PATH, ERRORS, LOC],
            body,
        ));
    }

    pub(super) fn list(&self, id: usize, layer: &InputLayer<'a>, present: Present<'a>) -> Stmt {
        let js = &self.js;
        let value = js.name(VALUE);
        let items = js.id("items");
        let many = js.id("many");
        let src = js.id("src");
        let out = js.id("out");
        let index = js.id("i");
        let item = js.id("item");
        let path = js.name(PATH);
        let input = js.id("variableInput");
        let body = vec![
            js.const_stmt(
                Name::fixed("items"),
                js.conditional(
                    self.is_array(value),
                    value,
                    self.runtime("iterableToArray", vec![value]),
                ),
            ),
            js.const_stmt(
                Name::fixed("many"),
                js.binary(Binary::StrictNotEqual, items, js.undefined()),
            ),
            js.const_stmt(
                Name::fixed("src"),
                js.conditional(many, items, js.array(vec![Some(value)])),
            ),
            js.const_stmt(Name::fixed("out"), js.array(vec![])),
            js.for_loop(
                Name::fixed("i"),
                js.int(0),
                js.binary(Binary::Less, index, js.member(src, "length")),
                js.post_increment(index),
                vec![
                    js.const_stmt(Name::fixed("item"), js.index(src, index)),
                    js.const_stmt(
                        Name::fixed("itemPath"),
                        js.conditional(many, self.path(path, index), path),
                    ),
                    js.const_stmt(
                        Name::fixed("itemHasValue"),
                        js.conditional(
                            many,
                            js.binary(Binary::StrictNotEqual, item, js.undefined()),
                            js.conditional(
                                js.binary(Binary::StrictNotEqual, input, js.undefined()),
                                self.has_own(input, js.member(path, "key")),
                                js.boolean(true),
                            ),
                        ),
                    ),
                    self.layer(
                        layer,
                        None,
                        present,
                        Site {
                            value: item,
                            target: js.index(out, index),
                            path: js.id("itemPath"),
                            has_value: js.id("itemHasValue"),
                            variable_input: None,
                            loc: js.name(LOC),
                            parent: Some(value),
                        },
                    ),
                ],
            ),
            js.return_stmt(out),
        ];
        js.function_decl(
            Name::numbered("list", id),
            vec![VALUE, PATH, ERRORS, LOC, Name::fixed("variableInput")],
            body,
        )
    }
}
