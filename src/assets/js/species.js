// Scientific ↔ Danish names for common nocturnal migrants. Used to give model labels Danish
// names, to match species across models (BirdNET, Perch, own) and as the built-in Danish list.
import { DA_NAMES } from "./species-da.js";

export const DK_SPECIES = [
  ["Turdus iliacus", "Rødvingedrossel"], ["Turdus philomelos", "Sangdrossel"], ["Turdus merula", "Solsort"],
  ["Turdus viscivorus", "Misteldrossel"], ["Turdus pilaris", "Sjagger"], ["Turdus torquatus", "Ringdrossel"],
  ["Erithacus rubecula", "Rødhals"], ["Phoenicurus phoenicurus", "Rødstjert"], ["Rallus aquaticus", "Vandrikse"],
  ["Porzana porzana", "Plettet rørvagtel"], ["Crex crex", "Engsnarre"], ["Coturnix coturnix", "Vagtel"],
  ["Scolopax rusticola", "Skovsneppe"], ["Gallinago media", "Tredækker"], ["Gallinago gallinago", "Dobbeltbekkasin"],
  ["Lymnocryptes minimus", "Enkeltbekkasin"], ["Numenius arquata", "Storspove"], ["Numenius phaeopus", "Lille regnspove"],
  ["Pluvialis apricaria", "Hjejle"], ["Pluvialis squatarola", "Strandhjejle"], ["Charadrius hiaticula", "Stor præstekrave"],
  ["Charadrius dubius", "Lille præstekrave"], ["Charadrius morinellus", "Pomeransfugl"], ["Vanellus vanellus", "Vibe"],
  ["Tringa totanus", "Rødben"], ["Tringa erythropus", "Sortklire"], ["Tringa ochropus", "Svaleklire"],
  ["Tringa glareola", "Tinksmed"], ["Tringa nebularia", "Hvidklire"], ["Actitis hypoleucos", "Mudderklire"],
  ["Calidris minuta", "Dværgryle"], ["Calidris alpina", "Almindelig ryle"], ["Calidris canutus", "Islandsk ryle"],
  ["Calidris falcinellus", "Kærløber"], ["Calidris ferruginea", "Krumnæbbet ryle"], ["Calidris temminckii", "Temmincksryle"],
  ["Calidris alba", "Sandløber"], ["Calidris pugnax", "Brushane"], ["Arenaria interpres", "Stenvender"],
  ["Haematopus ostralegus", "Strandskade"], ["Limosa lapponica", "Lille kobbersneppe"], ["Limosa limosa", "Stor kobbersneppe"],
  ["Recurvirostra avosetta", "Klyde"], ["Anas platyrhynchos", "Gråand"], ["Anas crecca", "Krikand"],
  ["Anas acuta", "Spidsand"], ["Mareca penelope", "Pibeand"], ["Mareca strepera", "Knarand"],
  ["Spatula clypeata", "Skeand"], ["Spatula querquedula", "Atlingand"], ["Aythya fuligula", "Troldand"],
  ["Aythya ferina", "Taffeland"], ["Bucephala clangula", "Hvinand"], ["Melanitta nigra", "Sortand"],
  ["Somateria mollissima", "Ederfugl"], ["Clangula hyemalis", "Havlit"], ["Branta bernicla", "Knortegås"],
  ["Anser anser", "Grågås"], ["Branta leucopsis", "Bramgås"], ["Anser albifrons", "Blisgås"],
  ["Anser fabalis", "Sædgås"], ["Anser brachyrhynchus", "Kortnæbbet gås"], ["Cygnus cygnus", "Sangsvane"],
  ["Cygnus columbianus", "Pibesvane"], ["Fulica atra", "Blishøne"], ["Gallinula chloropus", "Grønbenet rørhøne"],
  ["Ardea cinerea", "Fiskehejre"], ["Ardea alba", "Sølvhejre"], ["Botaurus stellaris", "Rørdrum"],
  ["Ixobrychus minutus", "Dværghejre"], ["Nycticorax nycticorax", "Nathejre"], ["Tachybaptus ruficollis", "Lille lappedykker"],
  ["Podiceps cristatus", "Toppet lappedykker"], ["Grus grus", "Trane"], ["Alauda arvensis", "Sanglærke"],
  ["Lullula arborea", "Hedelærke"], ["Anthus pratensis", "Engpiber"], ["Anthus trivialis", "Skovpiber"],
  ["Fringilla coelebs", "Bogfinke"], ["Fringilla montifringilla", "Kvækerfinke"], ["Emberiza citrinella", "Gulspurv"],
  ["Emberiza schoeniclus", "Rørspurv"], ["Pyrrhula pyrrhula", "Dompap"], ["Coccothraustes coccothraustes", "Kernebider"],
  ["Sturnus vulgaris", "Stær"], ["Strix aluco", "Natugle"], ["Asio otus", "Skovhornugle"],
  ["Asio flammeus", "Mosehornugle"], ["Tyto alba", "Slørugle"], ["Chroicocephalus ridibundus", "Hættemåge"],
  ["Larus canus", "Stormmåge"], ["Larus argentatus", "Sølvmåge"], ["Sterna hirundo", "Fjordterne"],
  ["Sterna paradisaea", "Havterne"], ["Gavia stellata", "Rødstrubet lom"], ["Caprimulgus europaeus", "Natravn"],
  ["Cuculus canorus", "Gøg"], ["Oriolus oriolus", "Pirol"],
];

// BirdNET's own Danish names for the rest (tools/labels); the built-in list above wins where both have a name.
const sciToDa = new Map([...Object.entries(DA_NAMES), ...DK_SPECIES.map(([s, d]) => [s.toLowerCase(), d])]);
const daToSci = new Map([...Object.entries(DA_NAMES).map(([s, d]) => [d.toLowerCase(), s]), ...DK_SPECIES.map(([s, d]) => [d.toLowerCase(), s])]);
/** Non-bird classes of BirdNET (the label repeats the English word as the "scientific" name). */
const NON_BIRD_DA = new Map([["dog", "Hund"], ["engine", "Motor"], ["environmental", "Omgivelser"], ["fireworks", "Fyrværkeri"],
  ["gun", "Skud"], ["human non-vocal", "Menneske (andre lyde)"], ["human vocal", "Menneske (stemme)"], ["human whistle", "Menneske (fløjt)"],
  ["noise", "Støj"], ["power tools", "Elværktøj"], ["siren", "Sirene"]]);
export const danishFor = (sci) => (sci ? sciToDa.get(sci.toLowerCase()) || NON_BIRD_DA.get(sci.toLowerCase()) : undefined);
export const sciFor = (da) => (da ? daToSci.get(da.toLowerCase()) : undefined);

/** Labels that are not birds in common bird models (noise, people, machines …). */
const NON_BIRD = /\b(human|vocal|whistle|speech|engine|car|vehicle|traffic|dog|cat|siren|gun|shot|firework|noise|silence|rain|wind|thunder|power tool|environment|music|airplane|aircraft|insect|frog|toad|cricket|katydid|cicada|bat|mammal|fox|deer)\b/i;
/** Genus endings / words that tell a non-bird taxon (frogs, insects …) in scientific names. */
const NON_BIRD_STRONG = /\b(human|vocal|speech|engine|vehicle|traffic|siren|firework|noise|silence|thunder|power tool|environment|music|airplane|aircraft|insect|frog|toad|katydid|cicada|mammal)\b/i;
const NON_BIRD_GENUS = /^(acris|anaxyrus|bufo|hyla|lithobates|pseudacris|rana|incilius|gryllus|oecanthus|neoconocephalus|allonemobius|conocephalus|microcentrum|orchelimum|pterophylla|scudderia|amblycorypha|eunemobius|neonemobius|cyrtoxipha|homo|canis|felis|vulpes|capreolus|cervus|dama|myotis|pipistrellus|nyctalus|eptesicus|plecotus|barbastella|rattus|sus|bos|equus|ovis|capra|lepus|sciurus|apodemus|alouatta|dryophytes|odocoileus|tamias|tamiasciurus)\b/i;

export const KINDS = [["bird", "Fugle"], ["amphibian", "Padder"], ["insect", "Insekter"], ["mammal", "Pattedyr"], ["other", "Andet (støj, mennesker, vejr, andre dyr)"]];
const AMPH = /^(acris|anaxyrus|bufo|hyla|hyliola|lithobates|pseudacris|rana|incilius|dryophytes|gastrophryne|eleutherodactylus)\b|\b(frog|toad|peeper)\b/i;
const INSECT = /^(gryllus|oecanthus|neoconocephalus|allonemobius|conocephalus|microcentrum|orchelimum|pterophylla|scudderia|amblycorypha|eunemobius|neonemobius|cyrtoxipha|miogryllus)\b|\b(cricket|katydid|cicada|conehead|trig|angle-wing|insect)\b/i;
const MAMMAL = /^(canis|felis|vulpes|capreolus|cervus|dama|myotis|pipistrellus|nyctalus|eptesicus|plecotus|barbastella|rattus|sus|bos|equus|ovis|capra|lepus|sciurus|apodemus|alouatta|odocoileus|tamias|tamiasciurus)\b|\b(dog|cat|fox|wolf|coyote|squirrel|monkey|deer|bat|mammal|animal)\b/i;
function kindOfNonBird(sci, name) {
  if (AMPH.test(sci || "") || AMPH.test(name || "")) return "amphibian";
  if (INSECT.test(sci || "") || INSECT.test(name || "")) return "insect";
  if (MAMMAL.test(sci || "") || MAMMAL.test(name || "")) return "mammal";
  return "other";
}

/**
 * Split a model label into parts. Understands
 *   "Turdus iliacus_Rødvingedrossel" (BirdNET), "Turdus iliacus" (Perch), "redwin" (codes),
 *   CSV lines "redwin,Turdus iliacus,Redwing" and plain names.
 */
export function parseLabel(raw) {
  let s = String(raw || "").trim();
  // engine label files mark animals that are not birds: "Rana arvalis_Moor Frog|amphibian"
  let given = "";
  const bar = s.match(/\|([a-z]+)$/);
  if (bar) { given = bar[1]; s = s.slice(0, -bar[0].length).trim(); }
  let sci = "", common = "", code = "";
  if (s.includes("_")) {
    const i = s.indexOf("_");
    sci = s.slice(0, i).trim(); common = s.slice(i + 1).trim();
  } else if (/[,;\t]/.test(s)) {
    const parts = s.split(/[,;\t]/).map((x) => x.trim().replace(/^"|"$/g, "")).filter(Boolean);
    for (const p of parts) {
      if (!sci && /^[A-Z][a-z]+ [a-z-]+( [a-z-]+)?$/.test(p)) sci = p;
      else if (!code && /^[a-z0-9]{4,8}$/.test(p)) code = p;
      else if (!common) common = p;
    }
  } else if (/^[A-Z][a-z]+ [a-z-]+( [a-z-]+)?$/.test(s)) sci = s;
  else if (/^[a-z0-9]{4,8}$/.test(s)) code = s;
  else common = s;
  const da = danishFor(sci);
  const display = da || common || sci || code || "?";
  // A real binomial is only matched against unambiguous words: "Fox Sparrow", "Bat Falcon", "Rain Quail" are birds.
  const binomial = sci && sci !== common;
  const rx = binomial ? NON_BIRD_STRONG : NON_BIRD;
  const nonBird = (sci && sci === common) || rx.test(common || "") || rx.test(code || "") ||
    (sci && NON_BIRD_GENUS.test(sci)) || (!sci && !code && NON_BIRD.test(display));
  if (given) {
    const k = KINDS.some(([id]) => id === given) && given !== "bird" ? given : "other";
    return { raw: s, sci, common, code, display, kind: k, key: (sci || common || code || s).toLowerCase(), nonBird: true };
  }
  const kind = !nonBird ? "bird" : kindOfNonBird(sci, common || code || display);
  return { raw: s, sci, common, code, display, kind, key: (sci || common || code || s).toLowerCase(), nonBird };
}

/** Normalised key used to compare species between models, lists and the geo filter. */
export function speciesKey(nameOrLabel) {
  const p = parseLabel(nameOrLabel);
  if (p.sci) return p.sci.toLowerCase();
  const sci = sciFor(p.display);
  return (sci || p.display).toLowerCase();
}
