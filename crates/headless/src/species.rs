//! Danish species names for exports, from the same list the web app uses (src/assets/js/species.js), so the CLI's
//! CSV/Raven/Audacity files name species like the UI does. Species not on the list keep the model's common name.

use std::collections::HashMap;
use std::sync::OnceLock;

const SOURCE: &str = include_str!("../../../src/assets/js/species.js");

/// The `["Scientific name", "Dansk navn"]` pairs of `DK_SPECIES`.
fn table() -> &'static HashMap<String, &'static str> {
    static T: OnceLock<HashMap<String, &'static str>> = OnceLock::new();
    T.get_or_init(|| {
        let start = SOURCE.find("DK_SPECIES = [").expect("species.js has DK_SPECIES");
        let body = &SOURCE[start..];
        let body = &body[..body.find("];").expect("DK_SPECIES ends with ];")];
        let mut map = HashMap::new();
        let mut rest = body;
        while let Some(i) = rest.find("[\"") {
            rest = &rest[i + 2..];
            let Some(j) = rest.find('"') else { break };
            let sci = &rest[..j];
            rest = &rest[j + 1..];
            let Some(k) = rest.find('"') else { break };
            rest = &rest[k + 1..];
            let Some(l) = rest.find('"') else { break };
            map.insert(sci.to_lowercase(), &rest[..l]);
            rest = &rest[l + 1..];
        }
        map
    })
}

/// Danish name for a scientific name, if the list has it.
pub fn danish(sci: &str) -> Option<&'static str> {
    table().get(&sci.trim().to_lowercase()).copied()
}

#[cfg(test)]
mod tests {
    #[test]
    fn reads_the_web_app_list() {
        assert_eq!(super::danish("Turdus iliacus"), Some("Rødvingedrossel"));
        assert_eq!(super::danish("Oriolus oriolus"), Some("Pirol"));
        assert_eq!(super::danish("Homo sapiens"), None);
        assert!(super::table().len() > 90);
    }
}
