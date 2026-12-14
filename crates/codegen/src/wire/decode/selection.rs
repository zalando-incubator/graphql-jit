use super::{Child, Done, Reader, Step};
use crate::wire::{Case, DecodeResult, Field, Value, ValueKind};

enum ValueFrame<'a> {
    List(bool),
    Object {
        non_null: bool,
        name: &'a str,
        is_type_of: bool,
        remaining: usize,
        fields: Vec<Field<'a>>,
    },
    Abstract {
        non_null: bool,
        name: &'a str,
        sync: bool,
        remaining: usize,
        cases: Vec<Case<'a>>,
    },
}

impl<'a> Value<'a> {
    fn new(non_null: bool, kind: ValueKind<'a>) -> Self {
        Self { non_null, kind }
    }
}

impl<'a> Reader<'a> {
    pub(super) fn fields(&mut self) -> DecodeResult<Vec<Field<'a>>> {
        self.list(|reader| {
            let mut field = reader.field_slot()?;
            field.value = reader.value()?;
            Ok(field)
        })
    }

    fn field_slot(&mut self) -> DecodeResult<Field<'a>> {
        Ok(Field {
            id: self.index()?,
            key: self.string()?,
            name: self.string()?,
            nodes: self.list(Self::index)?,
            condition: self.condition()?,
            args: if self.flags(1)? != 0 {
                Some(self.args()?)
            } else {
                None
            },
            // The caller fills the slot when the prefix child finishes.
            value: Value::new(false, ValueKind::Typename),
        })
    }

    pub(super) fn value(&mut self) -> DecodeResult<Value<'a>> {
        self.tree(Self::read_value, Self::resume_value)
    }

    fn read_value(&mut self) -> DecodeResult<Step<Value<'a>, ValueFrame<'a>>> {
        let tag = self.byte()?;
        let flags = if tag == 0 {
            0
        } else {
            self.flags(if tag == 3 { 1 } else { 3 })?
        };
        let non_null = flags & 1 != 0;
        let kind = match tag {
            0 => ValueKind::Typename,
            1 => ValueKind::Leaf {
                name: self.string()?,
                raw: flags & 2 != 0,
            },
            2 => {
                let name = self.string()?;
                let is_type_of = flags & 2 != 0;
                let remaining = self.count()?;
                if remaining != 0 {
                    let mut fields = Vec::with_capacity(remaining);
                    fields.push(self.field_slot()?);
                    return Ok(Child(ValueFrame::Object {
                        non_null,
                        name,
                        is_type_of,
                        remaining,
                        fields,
                    }));
                }
                ValueKind::Object {
                    name,
                    is_type_of,
                    fields: Vec::new(),
                }
            }
            3 => return Ok(Child(ValueFrame::List(non_null))),
            4 => {
                let name = self.string()?;
                let sync = flags & 2 != 0;
                let mut remaining = self.count()?;
                let mut cases = Vec::with_capacity(remaining);
                self.read_calls(&mut remaining, &mut cases)?;
                if remaining != 0 {
                    return Ok(Child(ValueFrame::Abstract {
                        non_null,
                        name,
                        sync,
                        remaining,
                        cases,
                    }));
                }
                ValueKind::Abstract { name, sync, cases }
            }
            _ => return Err("unknown completion"),
        };
        Ok(Done(Value::new(non_null, kind)))
    }

    fn resume_value(
        &mut self,
        frame: &mut ValueFrame<'a>,
        value: Value<'a>,
    ) -> DecodeResult<Option<Value<'a>>> {
        Ok(match frame {
            ValueFrame::List(non_null) => {
                Some(Value::new(*non_null, ValueKind::List(Box::new(value))))
            }
            ValueFrame::Object {
                non_null,
                name,
                is_type_of,
                remaining,
                fields,
            } => {
                fields.last_mut().unwrap().value = value;
                *remaining -= 1;
                if *remaining == 0 {
                    Some(Value::new(
                        *non_null,
                        ValueKind::Object {
                            name,
                            is_type_of: *is_type_of,
                            fields: std::mem::take(fields),
                        },
                    ))
                } else {
                    fields.push(self.field_slot()?);
                    None
                }
            }
            ValueFrame::Abstract {
                non_null,
                name,
                sync,
                remaining,
                cases,
            } => {
                if !matches!(value.kind, ValueKind::Object { .. }) {
                    return Err("invalid inline case");
                }
                cases.push(Case::Inline(value));
                *remaining -= 1;
                self.read_calls(remaining, cases)?;
                (*remaining == 0).then(|| {
                    Value::new(
                        *non_null,
                        ValueKind::Abstract {
                            name,
                            sync: *sync,
                            cases: std::mem::take(cases),
                        },
                    )
                })
            }
        })
    }

    fn read_calls(&mut self, remaining: &mut usize, cases: &mut Vec<Case<'a>>) -> DecodeResult<()> {
        while *remaining > 0 && self.bytes.first() == Some(&5) {
            self.byte()?;
            cases.push(Case::Call {
                name: self.string()?,
                id: self.index()?,
            });
            *remaining -= 1;
        }
        Ok(())
    }
}
