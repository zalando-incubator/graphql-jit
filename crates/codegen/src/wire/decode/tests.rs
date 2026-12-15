use super::{Reader, WIRE_VERSION, decode};
use crate::wire::{BoolValue, Condition, Input, ValueKind};

fn query_wire(version: u8, body: &[u8]) -> Vec<u8> {
    let mut bytes = b"GJIT".to_vec();
    bytes.push(version);
    let offset = 9 + body.len() as u32;
    bytes.extend(offset.to_le_bytes());
    bytes.extend(body);
    bytes.push(2);
    for string in [b"Query".as_slice(), b"x"] {
        bytes.extend((string.len() as u32).to_le_bytes());
        bytes.extend(string);
    }
    bytes
}

#[test]
fn accepts_only_version_one() {
    let body = [0; 7];
    assert_eq!(decode(&query_wire(1, &body)).unwrap().root, "Query");
    for version in std::iter::once(0).chain(2..=u8::MAX) {
        assert_eq!(
            decode(&query_wire(version, &body)).err(),
            Some("unknown plan version")
        );
    }
}

#[test]
fn rejects_extra_bytes() {
    assert_eq!(
        decode(&query_wire(WIRE_VERSION, &[0; 8])).err(),
        Some("trailing bytes")
    );
}

#[test]
fn deep_selection_preserves_the_tail_and_reports_truncation() {
    let depth = 16_000;
    let mut bytes = [3, 1].repeat(depth); // Non-null list completions.
    bytes.extend([0, 42]); // Typename completion, then an unrelated byte.
    let mut reader = Reader::new(&bytes);
    let value = reader.value().unwrap();
    let mut current = &value;
    for _ in 0..depth {
        assert!(current.non_null);
        let ValueKind::List(item) = &current.kind else {
            panic!("expected list")
        };
        current = item;
    }
    assert!(matches!(current.kind, ValueKind::Typename));
    assert_eq!(reader.byte(), Ok(42));
    drop(value);
    bytes.truncate(depth * 2);
    assert_eq!(Reader::new(&bytes).value().err(), Some("truncated input"));
}

#[test]
fn deep_conditions_and_inputs_preserve_sibling_order() {
    let depth = 16_000;
    // Executor, query, root, one AST node, no conditions or procedures, one field.
    let mut body = vec![0, 0, 0, 1, 1, 0, 0, 0, 0, 1];
    body.extend([0, 1, 1, 1, 0]); // Field ID, key, name, AST node list.
    body.extend([2, 2].repeat(depth)); // AND with a second child after the nested child.
    body.extend([1, 0, 3, 1]); // Include variable x.
    body.extend(std::iter::repeat_n(0, depth)); // Always for each second child.
    body.extend([1, 0, 1, 1]); // Resolver, zero literals, one argument named x.
    body.extend([8, 2].repeat(depth)); // List with a trailing hole after each nested item.
    body.extend([7, 1]); // String x.
    body.extend(std::iter::repeat_n(0, depth)); // Holes.
    body.extend([0, 0, 1, 2, 1]); // No parsed/variable bindings, raw leaf x.
    let bytes = query_wire(WIRE_VERSION, &body);

    let plan = decode(&bytes).unwrap();
    let field = &plan.fields[0];
    let mut condition = &field.condition;
    let mut input = &field.args.as_ref().unwrap().values[0].1;
    for _ in 0..depth {
        let Condition::All(parts) = condition else {
            panic!("expected conjunction")
        };
        let Input::List(items) = input else {
            panic!("expected list")
        };
        assert!(matches!(parts.as_slice(), [_, Condition::Always]));
        assert!(matches!(items.as_slice(), [_, Input::Hole]));
        condition = &parts[0];
        input = &items[0];
    }
    assert!(matches!(
        condition,
        Condition::Directive {
            include: BoolValue::Variable("x"),
            ..
        }
    ));
    assert!(matches!(input, Input::String("x")));
}
