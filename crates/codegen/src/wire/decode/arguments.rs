use super::{Child, Done, Reader, Step};
use crate::wire::{Args, DecodeResult, Input, Parsed, Required, Variable};

enum InputFrame<'a> {
    List {
        remaining: usize,
        items: Vec<Input<'a>>,
    },
    Object {
        null_proto: bool,
        remaining: usize,
        key: &'a str,
        entries: Vec<(&'a str, Input<'a>)>,
    },
}

impl<'a> Reader<'a> {
    pub(super) fn input(&mut self) -> DecodeResult<Input<'a>> {
        self.tree(Self::read_input, Self::resume_input)
    }

    fn read_input(&mut self) -> DecodeResult<Step<Input<'a>, InputFrame<'a>>> {
        let tag = self.byte()?;
        Ok(Done(match tag {
            0 => Input::Hole,
            1 => Input::Null,
            2 => Input::Undefined,
            3 | 4 => Input::Bool(tag == 4),
            5 => Input::Number(self.number()?),
            6 => Input::Date(self.number()?),
            7 => Input::String(self.string()?),
            8 => {
                let count = self.count()?;
                if count != 0 {
                    return Ok(Child(InputFrame::List {
                        remaining: count,
                        items: Vec::with_capacity(count),
                    }));
                }
                Input::List(Vec::new())
            }
            9 => {
                let null_proto = self.flags(1)? != 0;
                let count = self.count()?;
                if count != 0 {
                    return Ok(Child(InputFrame::Object {
                        null_proto,
                        remaining: count,
                        key: self.string()?,
                        entries: Vec::with_capacity(count),
                    }));
                }
                Input::Object {
                    null_proto,
                    entries: Vec::new(),
                }
            }
            10..=13 => Input::Bound {
                index: self.index()?,
                parsed: (tag - 10) & 1 != 0,
                call: tag >= 12,
            },
            _ => return Err("unknown input value"),
        }))
    }

    fn resume_input(
        &mut self,
        frame: &mut InputFrame<'a>,
        value: Input<'a>,
    ) -> DecodeResult<Option<Input<'a>>> {
        Ok(match frame {
            InputFrame::List { remaining, items } => {
                items.push(value);
                *remaining -= 1;
                (*remaining == 0).then(|| Input::List(std::mem::take(items)))
            }
            InputFrame::Object {
                null_proto,
                remaining,
                key,
                entries,
            } => {
                entries.push((*key, value));
                *remaining -= 1;
                if *remaining == 0 {
                    Some(Input::Object {
                        null_proto: *null_proto,
                        entries: std::mem::take(entries),
                    })
                } else {
                    *key = self.string()?;
                    None
                }
            }
        })
    }

    pub(super) fn args(&mut self) -> DecodeResult<Args<'a>> {
        let literals = self.index()?;
        let count = self.count()?;
        let mut values = Vec::with_capacity(count);
        for _ in 0..count {
            let name = self.string()?;
            values.push((name, self.input()?));
        }
        Ok(Args {
            literals,
            values,
            parsed: self.list(|r| {
                Ok(Parsed {
                    index: r.index()?,
                    arg: r.string()?,
                    ty: r.string()?,
                    printed: r.string()?,
                    at: r.list(Self::location)?,
                })
            })?,
            variables: self.list(|r| {
                let name = r.string()?;
                let path = r.list(Self::string)?;
                let non_null = match r.byte()? {
                    0 => None,
                    flag @ (1 | 2) => Some(Required {
                        null_message: r.string()?,
                        missing_message: if flag == 2 { Some(r.string()?) } else { None },
                        at: r.list(Self::location)?,
                    }),
                    _ => return Err("unknown variable flags"),
                };
                Ok(Variable {
                    name,
                    path,
                    non_null,
                })
            })?,
        })
    }
}
