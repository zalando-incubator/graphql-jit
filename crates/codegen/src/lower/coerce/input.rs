use super::{ERRORS, Lowerer, Present, Site};
use crate::wire::{DefaultValue, InputLayer, InputLeaf, Scalar};
use graphql_jit_js_ast::{Binary, Expr, Name, Stmt};

impl<'a> Lowerer<'a> {
    pub(super) fn layer(
        &self,
        layer: &InputLayer<'a>,
        default: Option<&'a DefaultValue<'a>>,
        present: Present<'a>,
        site: Site,
    ) -> Stmt {
        self.js.if_stmt(
            self.js.binary(Binary::Equal, site.value, self.js.null()),
            self.nullish(layer, default, &site),
            self.present(present, &site),
        )
    }

    fn nullish(
        &self,
        layer: &InputLayer<'a>,
        default: Option<&'a DefaultValue<'a>>,
        site: &Site,
    ) -> Vec<Stmt> {
        let js = &self.js;
        let default_body = match default {
            None => vec![],
            Some(DefaultValue::Const(value)) => vec![self.set(
                site.target,
                super::super::literals::input(js, value, |index, _| self.binding(index)),
            )],
            Some(DefaultValue::Recoerce { dep, message }) => {
                let result = js.id("defaultValue");
                vec![
                    js.const_stmt(Name::fixed("defaultValue"), js.call(self.binding(*dep), [])),
                    js.if_stmt(
                        js.binary(Binary::StrictEqual, result, js.undefined()),
                        vec![self.report(
                            "invalidDefault",
                            site.loc,
                            site.path,
                            [js.str(*message)],
                        )],
                        vec![self.set(site.target, result)],
                    ),
                ]
            }
        };
        if !layer.non_null {
            return vec![js.if_stmt(
                site.has_value,
                vec![self.set(site.target, js.null())],
                default_body,
            )];
        }
        let report = |present| {
            let ty = js.str(layer.ty);
            if let Some(parent) = site.parent {
                self.report("requiredNested", site.loc, site.path, [parent, ty, present])
            } else {
                self.report("required", site.loc, site.path, [ty, present])
            }
        };
        if default_body.is_empty() {
            vec![report(site.has_value)]
        } else {
            vec![js.if_stmt(site.has_value, vec![report(js.boolean(true))], default_body)]
        }
    }

    fn invalid(&self, site: &Site, message: Expr, original: Option<Expr>) -> Stmt {
        self.report(
            "invalid",
            site.loc,
            site.path,
            [site.value, message].into_iter().chain(original),
        )
    }

    fn present(&self, present: Present<'a>, site: &Site) -> Vec<Stmt> {
        let js = &self.js;
        let value = &site.value;
        let (name, list) = match present {
            Present::Leaf(InputLeaf::Builtin(scalar)) => return vec![self.builtin(scalar, site)],
            Present::Leaf(InputLeaf::Custom { name, dep }) => {
                let result = js.id("parsed");
                let message = js.str(format!("Expected type {name}."));
                return vec![js.try_catch(
                    vec![
                        js.const_stmt(Name::fixed("parsed"), js.call(self.binding(dep), [*value])),
                        js.if_stmt(
                            js.binary(
                                Binary::Or,
                                js.binary(Binary::StrictEqual, result, js.undefined()),
                                js.binary(Binary::StrictNotEqual, result, result),
                            ),
                            vec![self.invalid(site, message, None)],
                            vec![],
                        ),
                        self.set(site.target, result),
                    ],
                    Name::fixed("error"),
                    vec![self.invalid(site, message, Some(js.id("error")))],
                )];
            }
            Present::Leaf(InputLeaf::Enum { name, dep }) => {
                let result = js.id("enumValue");
                let message = js.str(format!("Expected type {name}."));
                return vec![js.if_stmt(
                    self.is_type(*value, "string"),
                    vec![
                        js.const_stmt(
                            Name::fixed("enumValue"),
                            js.call(self.binding(dep), [*value]),
                        ),
                        js.if_stmt(
                            result,
                            vec![self.set(site.target, js.member(result, "value"))],
                            vec![self.invalid(site, message, None)],
                        ),
                    ],
                    vec![self.invalid(site, message, None)],
                )];
            }
            Present::Leaf(InputLeaf::Object(id)) => (Name::numbered("object", id), false),
            Present::List(id) => (Name::numbered("list", id), true),
        };
        let mut args = vec![*value, site.path, js.name(ERRORS), site.loc];
        if list {
            args.extend(site.variable_input);
        }
        vec![self.set(site.target, js.call(js.name(name), args))]
    }

    fn is_type(&self, value: Expr, ty: &'static str) -> Expr {
        self.js.binary(
            Binary::StrictEqual,
            self.js.typeof_expr(value),
            self.js.str(ty),
        )
    }

    fn builtin(&self, scalar: Scalar, site: &Site) -> Stmt {
        let js = &self.js;
        let value = &site.value;
        let accept = || vec![self.set(site.target, *value)];
        let check_number = |method| js.call(js.member(js.id("Number"), method), [*value]);
        let reject = |method| vec![self.report(method, site.loc, site.path, [*value])];
        match scalar {
            Scalar::Id => js.if_stmt(
                self.is_type(*value, "string"),
                accept(),
                vec![js.if_stmt(
                    check_number("isInteger"),
                    vec![self.set(site.target, js.call(js.member(*value, "toString"), []))],
                    reject("invalidID"),
                )],
            ),
            Scalar::String => js.if_stmt(
                self.is_type(*value, "string"),
                accept(),
                reject("invalidString"),
            ),
            Scalar::Boolean => js.if_stmt(
                self.is_type(*value, "boolean"),
                accept(),
                reject("invalidBoolean"),
            ),
            Scalar::Int => js.if_stmt(
                check_number("isInteger"),
                vec![js.if_stmt(
                    js.binary(
                        Binary::Or,
                        js.binary(Binary::Greater, *value, js.int(2147483647)),
                        js.binary(Binary::Less, *value, js.number(-2147483648.0)),
                    ),
                    reject("invalidIntRange"),
                    accept(),
                )],
                reject("invalidInt"),
            ),
            Scalar::Float => js.if_stmt(check_number("isFinite"), accept(), reject("invalidFloat")),
        }
    }
}
