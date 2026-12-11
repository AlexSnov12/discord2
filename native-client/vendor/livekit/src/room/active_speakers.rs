/// Applies partial speaker updates. An entry with no value stops that speaker.
pub(crate) fn merge<T, Id: Eq>(
    active: &mut Vec<T>,
    changes: impl IntoIterator<Item = (Id, Option<T>)>,
    id_of: impl Fn(&T) -> Id,
) {
    for (id, speaker) in changes {
        active.retain(|participant| id_of(participant) != id);
        active.extend(speaker);
    }
}

#[cfg(test)]
mod tests {
    use super::merge;

    #[test]
    fn overlapping_voices_survive_updates_for_a_different_speaker() {
        let id_of = |speaker: &(&'static str, u8)| speaker.0;
        let mut active = Vec::new();

        merge(&mut active, [("ana", Some(("ana", 5)))], id_of);
        merge(&mut active, [("bruno", Some(("bruno", 3)))], id_of);
        assert_eq!(active, [("ana", 5), ("bruno", 3)]);

        merge(&mut active, [("bruno", Some(("bruno", 4)))], id_of);
        assert_eq!(active, [("ana", 5), ("bruno", 4)]);

        merge(&mut active, [("bruno", None)], id_of);
        assert_eq!(active, [("ana", 5)]);

        merge(&mut active, [("ana", None)], id_of);
        assert!(active.is_empty());
    }
}
