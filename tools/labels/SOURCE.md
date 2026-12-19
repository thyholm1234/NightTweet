# Danish species names

`BirdNET_GLOBAL_6K_V2.4_Labels_da.txt` is the Danish label file of BirdNET V2.4, unchanged, from
BirdNET-Analyzer v2.4.0 (`birdnet_analyzer/labels/V2.4/`), https://github.com/birdnet-team/BirdNET-Analyzer.
Licence: CC BY-NC-SA 4.0, the same as the BirdNET model (Cornell Lab of Ornithology / Chemnitz University of Technology).

`make_species_da.py` turns it into `src/assets/js/species-da.js`: scientific name → Danish name, only where the
Danish file has a real translation (the name differs from the English one in the model's own `labels.txt`).
The built-in list in `species.js` (`DK_SPECIES`) still wins, so names users already type (fx Rødvingedrossel) stay.

    python3 tools/labels/make_species_da.py
