use crate::{compile_coercer, compile_executor, dump};
use insta::assert_snapshot;

fn snapshot_lowering(name: &str, bytes: &[u8], debug: bool) {
    let compiled = compile_executor(bytes, debug).unwrap();
    if debug {
        assert!(compiled.source.starts_with("function query("));
    } else {
        assert!(compiled.source.contains("return function query("));
    }

    let tables = serde_json::from_str::<serde_json::Value>(&compiled.tables).unwrap();
    let tables = serde_json::to_string_pretty(&tables).unwrap();
    assert_snapshot!(name, format!("{}\n\n{tables}", compiled.source.trim_end()));
}

macro_rules! fixture {
    ($name:expr) => {
        include_bytes!(concat!("../fixtures/", $name, ".bin"))
    };
}

macro_rules! lowering_tests {
    ($($name:ident),+ $(,)?) => {
        $(
            #[test]
            fn $name() {
                snapshot_lowering(stringify!($name), fixture!(stringify!($name)), false);
            }
        )+
    };
}

lowering_tests!(
    leaf,
    nullability,
    lists,
    abstract_type,
    arguments,
    directives,
    error_sites,
    mutation,
    subscription,
);

#[test]
fn debug_mode() {
    snapshot_lowering("debug_mode", fixture!("leaf"), true);
}

#[test]
fn js_encoder_wire_round_trip() {
    assert_snapshot!("wire_arguments", dump(fixture!("arguments")).unwrap());
}

macro_rules! coercer_tests {
    ($($name:ident),+ $(,)?) => {
        $(
            #[test]
            fn $name() {
                let bytes = fixture!(stringify!($name));
                let compact = compile_coercer(bytes, false).unwrap();
                assert!(compact.starts_with("return "));
                let source = compile_coercer(bytes, true).unwrap();
                assert_snapshot!(stringify!($name), source.trim_end());
            }
        )+
    };
}

coercer_tests!(
    coercer_scalar,
    coercer_enum,
    coercer_object,
    coercer_nested_list,
    coercer_non_null,
    coercer_default,
    coercer_circular,
);

#[test]
fn compiler_entry_points_reject_the_other_plan_kind() {
    assert_eq!(
        compile_executor(fixture!("coercer_circular"), false).err(),
        Some("expected executor plan")
    );
    assert_eq!(
        compile_coercer(fixture!("leaf"), false).err(),
        Some("expected coercer plan")
    );
}
