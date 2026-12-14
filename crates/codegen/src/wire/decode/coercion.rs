use super::{Reader, open};
use crate::wire::{
    Coercer, CoercionInput, DecodeResult, DefaultValue, Input, InputLayer, InputLeaf, InputObject,
    Scalar, VariableDefinition,
};

fn index_in(index: usize, count: usize) -> DecodeResult<usize> {
    (index < count)
        .then_some(index)
        .ok_or("invalid coercer reference")
}

fn check_default(value: &Input<'_>, dependencies: usize) -> DecodeResult<()> {
    let mut pending = vec![value];
    while let Some(value) = pending.pop() {
        match value {
            Input::Bound { index, parsed, .. } => {
                if *parsed {
                    return Err("unexpected parsed argument in coercer");
                }
                index_in(*index, dependencies)?;
            }
            Input::List(items) => pending.extend(items),
            Input::Object { entries, .. } => pending.extend(entries.iter().map(|(_, v)| v)),
            _ => {}
        }
    }
    Ok(())
}

impl<'a> Reader<'a> {
    fn coercion_input(&mut self, dependencies: usize) -> DecodeResult<CoercionInput<'a>> {
        let default = match self.byte()? {
            0 => None,
            1 => {
                let input = self.input()?;
                check_default(&input, dependencies)?;
                Some(DefaultValue::Const(input))
            }
            2 => Some(DefaultValue::Recoerce {
                dep: index_in(self.index()?, dependencies)?,
                message: self.string()?,
            }),
            _ => return Err("unexpected coercer default tag"),
        };
        let mut layers = Vec::new();
        let leaf = loop {
            layers.push(InputLayer {
                non_null: self.flags(1)? != 0,
                ty: self.string()?,
            });
            break match self.byte()? {
                0 => continue,
                1 => InputLeaf::Builtin(Scalar::Id),
                2 => InputLeaf::Builtin(Scalar::String),
                3 => InputLeaf::Builtin(Scalar::Boolean),
                4 => InputLeaf::Builtin(Scalar::Int),
                5 => InputLeaf::Builtin(Scalar::Float),
                6 => InputLeaf::Custom {
                    name: self.string()?,
                    dep: index_in(self.index()?, dependencies)?,
                },
                7 => InputLeaf::Enum {
                    name: self.string()?,
                    dep: index_in(self.index()?, dependencies)?,
                },
                8 => InputLeaf::Object(self.index()?),
                _ => return Err("unexpected coercer input type"),
            };
        };
        Ok(CoercionInput {
            default,
            layers,
            leaf,
        })
    }
}

pub fn decode_coercer(bytes: &[u8]) -> DecodeResult<Coercer<'_>> {
    let (mut reader, escaped) = open(bytes)?;
    if reader.byte()? != 1 {
        return Err("expected coercer plan");
    }
    let dependency_count = reader.index()?;
    let variables = reader.list(|reader| {
        Ok(VariableDefinition {
            name: reader.string()?,
            own_key_only: reader.flags(1)? != 0,
            at: reader.list(Reader::location)?,
            input: reader.coercion_input(dependency_count)?,
        })
    })?;
    let objects = reader.list(|reader| {
        Ok(InputObject {
            name: reader.string()?,
            one_of: reader.flags(1)? != 0,
            fields: reader
                .list(|reader| Ok((reader.string()?, reader.coercion_input(dependency_count)?)))?,
        })
    })?;
    reader.done()?;
    let inputs = variables.iter().map(|variable| &variable.input).chain(
        objects
            .iter()
            .flat_map(|object| object.fields.iter().map(|(_, input)| input)),
    );
    for input in inputs {
        if let InputLeaf::Object(index) = input.leaf {
            index_in(index, objects.len())?;
        }
    }
    Ok(Coercer {
        variables,
        objects,
        escaped,
    })
}
