//! Result formats: CSV, JSON, Raven Pro selection table, Audacity labels.

use nattraek_core::Detection;

pub fn extension(format: &str) -> &'static str {
    match format {
        "csv" => "csv",
        "json" => "json",
        "raven" => "selections.txt",
        _ => "labels.txt",
    }
}

fn csv_field(s: &str) -> String {
    if s.contains([',', '"', '\n']) {
        format!("\"{}\"", s.replace('"', "\"\""))
    } else {
        s.to_string()
    }
}

/// `file` is the audio file's name; `band` the frequency range shown in Raven (Hz).
pub fn render(format: &str, file: &str, dets: &[Detection], band: (f32, f32)) -> Result<String, String> {
    let mut out = String::new();
    match format {
        "csv" => {
            out.push_str("file,start_s,end_s,species,common_name,confidence,model\n");
            for d in dets {
                out.push_str(&format!(
                    "{},{:.3},{:.3},{},{},{:.4},{}\n",
                    csv_field(file),
                    d.t_start,
                    d.t_end,
                    csv_field(&d.species),
                    csv_field(&d.common),
                    d.confidence,
                    csv_field(&d.model)
                ));
            }
        }
        "json" => {
            let v = serde_json::json!({"file": file, "detections": dets});
            out = serde_json::to_string_pretty(&v).map_err(|e| e.to_string())?;
            out.push('\n');
        }
        "raven" => {
            out.push_str(
                "Selection\tView\tChannel\tBegin File\tBegin Time (s)\tEnd Time (s)\tLow Freq (Hz)\tHigh Freq (Hz)\tCommon Name\tSpecies\tConfidence\tModel\n",
            );
            for (i, d) in dets.iter().enumerate() {
                out.push_str(&format!(
                    "{}\tSpectrogram 1\t1\t{}\t{:.3}\t{:.3}\t{:.0}\t{:.0}\t{}\t{}\t{:.4}\t{}\n",
                    i + 1,
                    file,
                    d.t_start,
                    d.t_end,
                    band.0,
                    band.1,
                    d.common.replace('\t', " "),
                    d.species.replace('\t', " "),
                    d.confidence,
                    d.model
                ));
            }
        }
        "audacity" => {
            for d in dets {
                out.push_str(&format!(
                    "{:.6}\t{:.6}\t{} ({:.0} %)\n",
                    d.t_start,
                    d.t_end,
                    d.common.replace('\t', " "),
                    d.confidence * 100.0
                ));
            }
        }
        other => {
            return Err(format!(
                "ukendt format «{other}» (brug csv, json, raven eller audacity)"
            ))
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn det() -> Detection {
        Detection {
            t_start: 3.0,
            t_end: 6.0,
            class: 1,
            species: "Turdus iliacus".into(),
            common: "Redwing, \"Tweed\"".into(),
            confidence: 0.8765,
            model: "birdnet-v2.4".into(),
        }
    }

    #[test]
    fn formats() {
        let d = [det()];
        let csv = render("csv", "a.wav", &d, (0.0, 0.0)).unwrap();
        assert!(csv.lines().nth(1).unwrap().contains("\"Redwing, \"\"Tweed\"\"\""));
        let raven = render("raven", "a.wav", &d, (150.0, 15000.0)).unwrap();
        assert_eq!(raven.lines().nth(1).unwrap().split('\t').count(), 12);
        let aud = render("audacity", "a.wav", &d, (0.0, 0.0)).unwrap();
        assert!(aud.starts_with("3.000000\t6.000000\t"));
        assert!(render("json", "a.wav", &d, (0.0, 0.0))
            .unwrap()
            .contains("Turdus iliacus"));
        assert!(render("xls", "a.wav", &d, (0.0, 0.0)).is_err());
    }
}
