use super::{Ast, Binary, ESCAPE_MARKER, Expr, Name};
use oxc_allocator::Allocator;
use oxc_ast::ast::{Expression, ObjectPropertyKind, PropertyKey, Statement};
use oxc_parser::{ParseOptions, Parser};
use oxc_span::SourceType;
use proptest::prelude::*;

const STRINGS: &[(&str, &str)] = &[
    ("'\"", r#""'\"""#),
    ("\\", r#""\\""#),
    (
        "\0\u{8}\t\n\u{b}\u{c}\r\u{1f}",
        r#""\u0000\u0008\u0009\u000a\u000b\u000c\u000d\u001f""#,
    ),
    ("\u{2028}\u{2029}", r#""\u2028\u2029""#),
    ("\u{f0000}d800", r#""\ud800""#),
    ("x\u{f0000}dc00y", r#""x\udc00y""#),
    ("\u{f0000}\u{f0000}d800", "\"\u{f0000}d800\""),
    ("🙂", "\"🙂\""), // D83D DE42, a paired surrogate in UTF-16.
    ("🌍", "\"🌍\""),
    ("${", r#""${""#),
    ("</script>", r#""</script>""#),
];

const NUMBERS: &[f64] = &[
    -0.0,
    f64::NAN,
    f64::INFINITY,
    f64::NEG_INFINITY,
    1e21,
    5e-324,
    42.0,
];

fn print_expr<'a>(js: Ast<'a>, expr: Expr) -> String {
    let stmt = js.return_stmt(expr);
    js.print(vec![stmt])
}

fn parse<'a>(arena: &'a Allocator, source: &'a str) -> oxc_ast::ast::Program<'a> {
    let parsed = Parser::new(arena, source, SourceType::cjs())
        .with_options(ParseOptions {
            allow_return_outside_function: true,
            preserve_parens: false,
            ..ParseOptions::default()
        })
        .parse();
    assert!(
        parsed.diagnostics.is_empty(),
        "{source}\n{:?}",
        parsed.diagnostics
    );
    parsed.program
}

fn returned<'a>(program: &'a oxc_ast::ast::Program<'a>) -> &'a Expression<'a> {
    let [Statement::ReturnStatement(stmt)] = program.body.as_slice() else {
        panic!("expected one return statement");
    };
    stmt.argument.as_ref().unwrap()
}

#[test]
fn quotes_focused_string_literals() {
    for &(value, expected) in STRINGS {
        let js = Ast::new(true, false);
        let expr = js.str(value);
        assert_eq!(print_expr(js, expr), format!("return {expected};"));
    }
}

#[test]
fn numeric_literals_preserve_javascript_values() {
    for &value in NUMBERS {
        let js = Ast::new(false, false);
        let expr = js.number(value);
        let source = print_expr(js, expr);
        let arena = Allocator::default();
        let program = parse(&arena, &source);
        let actual = match returned(&program) {
            Expression::NumericLiteral(lit) => lit.value,
            Expression::Identifier(id) if id.name == "NaN" => f64::NAN,
            Expression::UnaryExpression(expr) if expr.operator.as_str() == "-" => {
                let Expression::NumericLiteral(lit) = &expr.argument else {
                    panic!("expected a negative numeric literal: {source}");
                };
                -lit.value
            }
            _ => panic!("expected a number: {source}"),
        };
        if value.is_nan() {
            assert!(actual.is_nan(), "{source}");
        } else {
            assert_eq!(actual.to_bits(), value.to_bits(), "{source}");
        }
    }

    for value in [0, 42, 1_000_000] {
        let js = Ast::new(false, false);
        let expr = js.int(value);
        assert_eq!(print_expr(js, expr), format!("return {value};"));
    }
}

fn properties<'a>(js: &Ast<'a>) -> Expr {
    js.object(vec![
        js.named_property("__proto__", js.null()),
        js.computed_property(js.str("__proto__"), js.int(1)),
        js.string_property("constructor", js.int(2)),
        js.string_property("default", js.int(3)),
        js.named_property("class", js.member(js.id("obj"), "return")),
    ])
}

#[test]
fn preserves_reserved_and_computed_property_keys() {
    let js = Ast::new(false, false);
    let expr = properties(&js);
    assert_eq!(
        print_expr(js, expr),
        r#"return {__proto__:null,["__proto__"]:1,"constructor":2,"default":3,class:obj.return};"#
    );
    let js = Ast::new(false, false);
    let expr = js.object(vec![js.string_property("__proto__", js.null())]);
    assert_eq!(print_expr(js, expr), r#"return {"__proto__":null};"#);
}

// These are the operator and operand combinations used by lowering.
fn precedence<'a>(js: &Ast<'a>) -> Vec<(Expr, &'static str)> {
    let a = || js.id("a");
    let b = || js.id("b");
    let c = || js.id("c");
    let and = |left, right| js.binary(Binary::And, left, right);
    let or = |left, right| js.binary(Binary::Or, left, right);
    let empty_call = |callee| js.call(callee, []);
    let comparison = |op, right| js.binary(op, js.key(a(), "x"), right);
    let marked = || {
        js.sequence(
            js.assign(js.index(a(), js.int(0)), js.boolean(true)),
            js.null(),
        )
    };

    vec![
        (and(a(), or(b(), c())), "(a&&(b||c))"),
        (and(or(a(), b()), c()), "((a||b)&&c)"),
        (or(a(), and(b(), c())), "(a||(b&&c))"),
        (or(and(a(), b()), c()), "((a&&b)||c)"),
        (and(and(a(), b()), c()), "(a&&b&&c)"),
        (and(a(), and(b(), c())), "(a&&b&&c)"),
        (or(or(a(), b()), c()), "(a||b||c)"),
        (or(a(), or(b(), c())), "(a||b||c)"),
        (
            and(comparison(Binary::StrictEqual, js.undefined()), b()),
            r#"((a["x"]===void 0)&&b)"#,
        ),
        (
            or(
                js.binary(Binary::GreaterEqual, a(), js.member(b(), "length")),
                empty_call(c()),
            ),
            "((a>=b.length)||c())",
        ),
        (
            js.binary(Binary::Greater, js.member(a(), "length"), js.int(0)),
            "(a.length>0)",
        ),
        (
            js.conditional(
                comparison(Binary::Equal, js.null()),
                js.null(),
                js.conditional(
                    comparison(Binary::InstanceOf, js.id("Error")),
                    empty_call(b()),
                    js.conditional(js.not(empty_call(c())), js.null(), a()),
                ),
            ),
            r#"((a["x"]==null)?null:((a["x"] instanceof Error)?b():((!c())?null:a)))"#,
        ),
        (
            js.object(vec![js.string_property(
                "field",
                js.conditional(and(a(), b()), marked(), js.undefined()),
            )]),
            r#"{"field":((a&&b)?((a[0]=true),null):void 0)}"#,
        ),
        (js.not(empty_call(a())), "(!a())"),
        (
            empty_call(js.index(a(), js.post_increment(b()))),
            "a[(b++)]()",
        ),
        (
            js.call(
                js.member(js.member(a(), "prototype"), "call"),
                [b(), js.str("x")],
            ),
            r#"a.prototype.call(b,"x")"#,
        ),
        (
            js.call(
                js.arrow_block(vec![Name::fixed("x")], vec![js.return_stmt(js.id("x"))]),
                [a()],
            ),
            "((x)=>{return x;})(a)",
        ),
        (
            js.call(
                a(),
                [js.arrow_expr(vec![], empty_call(js.key(b(), "resolver")))],
            ),
            r#"a((()=>(b["resolver"]())))"#,
        ),
        (
            js.construct(
                Name::fixed("Promise"),
                vec![js.arrow_expr(
                    vec![Name::fixed("resolve")],
                    js.assign(a(), js.id("resolve")),
                )],
            ),
            "new Promise(((resolve)=>((a=resolve))))",
        ),
        (
            js.construct(Name::fixed("Date"), vec![js.int(0)]),
            "new Date(0)",
        ),
    ]
}

#[test]
fn groups_expressions_used_by_lowering() {
    let js = Ast::new(false, false);
    let cases = precedence(&js);
    let (body, expected): (Vec<_>, String) = cases
        .into_iter()
        .map(|(expr, source)| (js.return_stmt(expr), format!("return {source};")))
        .unzip();
    assert_eq!(js.print(body), expected);
}

#[test]
fn prints_sparse_array_elisions() {
    let js = Ast::new(false, false);
    let expr = js.array(vec![None, Some(js.null()), None, None]);
    assert_eq!(print_expr(js, expr), "return [,null,,,];");
}

fn wire_text(units: &[u16]) -> String {
    let mut text = String::new();
    for scalar in char::decode_utf16(units.iter().copied()) {
        match scalar {
            Ok(c) => {
                text.push(c);
                if c == ESCAPE_MARKER {
                    text.push(c);
                }
            }
            Err(err) => text.push_str(&format!("{ESCAPE_MARKER}{:04x}", err.unpaired_surrogate())),
        }
    }
    text
}

fn print_text_and_key<'a>(js: Ast<'a>, text: &'a str) -> String {
    let expr = js.object(vec![js.string_property(text, js.str(text))]);
    print_expr(js, expr)
}

fn parsed_text_and_key(source: &str) -> (Vec<u16>, Vec<u16>) {
    let arena = Allocator::default();
    let program = parse(&arena, source);
    let Expression::ObjectExpression(object) = returned(&program) else {
        panic!("expected object: {source}");
    };
    let [ObjectPropertyKind::ObjectProperty(prop)] = object.properties.as_slice() else {
        panic!("expected one property: {source}");
    };
    let PropertyKey::StaticStringLiteral(key) = &prop.key else {
        panic!("expected a quoted key: {source}");
    };
    let Expression::StringLiteral(value) = &prop.value else {
        panic!("expected a string value: {source}");
    };
    (
        key.value.encode_utf16().collect(),
        value.value.encode_utf16().collect(),
    )
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(96))]

    #[test]
    fn string_values_and_names_round_trip_as_utf16(units in prop_oneof![
        "[A-Za-z_][A-Za-z_0-9]{0,31}".prop_map(|name| name.encode_utf16().collect()),
        any::<String>().prop_map(|text| text.encode_utf16().collect()),
        prop::collection::vec(prop_oneof![any::<u16>(), 0xd800u16..=0xdfff], 0..48),
    ]) {
        let text = wire_text(&units);
        for pretty in [false, true] {
            let source = print_text_and_key(Ast::new(true, pretty), &text);
            let (key, value) = parsed_text_and_key(&source);
            prop_assert_eq!(key, &units[..], "{}", source);
            prop_assert_eq!(value, &units[..], "{}", source);
        }
    }
}
