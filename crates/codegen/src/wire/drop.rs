use super::{Case, Condition, Input, Value, ValueKind};

// Prefix trees own their children, but dropping a deep tree must not call
// the destructor recursively. Detach children before dropping each node; this
// keeps the 600-level query in `wasm-plan.test.ts` off the WASM call stack.
impl Drop for Value<'_> {
    fn drop(&mut self) {
        fn owns_children(value: &Value<'_>) -> bool {
            !matches!(value.kind, ValueKind::Typename | ValueKind::Leaf { .. })
        }

        fn children<'a>(value: &mut Value<'a>, pending: &mut Vec<Value<'a>>) {
            match std::mem::replace(&mut value.kind, ValueKind::Typename) {
                ValueKind::Object { fields, .. } => pending.extend(
                    fields
                        .into_iter()
                        .map(|field| field.value)
                        .filter(owns_children),
                ),
                ValueKind::List(child) if owns_children(&child) => pending.push(*child),
                ValueKind::Abstract { cases, .. } => {
                    pending.extend(cases.into_iter().filter_map(|case| match case {
                        Case::Inline(value) => Some(value),
                        Case::Call { .. } => None,
                    }))
                }
                _ => {}
            }
        }
        if !owns_children(self) {
            return;
        }
        let mut pending = Vec::new();
        children(self, &mut pending);
        while let Some(mut value) = pending.pop() {
            children(&mut value, &mut pending);
        }
    }
}

impl Drop for Condition<'_> {
    fn drop(&mut self) {
        let (Self::All(children) | Self::Any(children)) = self else {
            return;
        };
        if children.is_empty() {
            return;
        }
        let mut pending = std::mem::take(children);
        while let Some(mut value) = pending.pop() {
            if let Self::All(children) | Self::Any(children) = &mut value {
                pending.append(children);
            }
        }
    }
}

impl Drop for Input<'_> {
    fn drop(&mut self) {
        fn children<'a>(value: &mut Input<'a>, pending: &mut Vec<Input<'a>>) {
            match value {
                Input::List(items) => pending.append(items),
                Input::Object { entries, .. } => {
                    pending.extend(entries.drain(..).map(|(_, value)| value))
                }
                _ => {}
            }
        }
        if !matches!(self, Self::List(items) if !items.is_empty())
            && !matches!(self, Self::Object { entries, .. } if !entries.is_empty())
        {
            return;
        }
        let mut pending = Vec::new();
        children(self, &mut pending);
        while let Some(mut value) = pending.pop() {
            children(&mut value, &mut pending);
        }
    }
}
