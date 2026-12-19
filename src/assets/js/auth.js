// Sign-in card (used on the landing page and /login).
// This version keeps the profile in the browser; no server stores passwords.
import { $, session } from "./common.js";
import { detect, serverInfo } from "./transport/index.js";

export function mountAuth(root = document) {
  const card = $("[data-auth]", root);
  if (!card) return;
  const q = (s) => $(s, card);
  const msg = q("[data-auth-msg]");
  let mode = "signin";
  const say = (text, kind = "") => { msg.textContent = text; msg.className = `notice auth-msg ${kind}`; msg.hidden = false; };
  const setMode = (m) => {
    mode = m;
    const up = m === "signup";
    q("[data-auth-title]").textContent = up ? "Opret en konto" : "Log ind på Nattræk";
    q("[data-auth-sub]").textContent = up ? "Gratis – kom i gang med det samme." : "Dine optællinger og modeller gemmes på din profil.";
    q("[data-auth-submit]").textContent = up ? "Opret konto" : "Log ind";
    q("[data-signup-only]").hidden = !up;
    q("[data-to-signup-line]").hidden = up;
    q("[data-to-signin-line]").hidden = !up;
    q("[data-forgot]").hidden = up;
    q("[data-login-label]").textContent = up ? "E-mail" : "E-mail eller brugernavn";
    q("[data-auth-pw]").autocomplete = up ? "new-password" : "current-password";
    msg.hidden = true;
  };
  if (location.hash === "#opret") setMode("signup");
  q("[data-to-signup]").addEventListener("click", () => setMode("signup"));
  q("[data-to-signin]").addEventListener("click", () => setMode("signin"));

  const finish = (name, kind) => {
    session.set(name, kind);
    say(`Velkommen, ${name}! Åbner analysen …`, "ok");
    setTimeout(() => (location.href = "/app/"), 600);
  };
  q("[data-auth-form]").addEventListener("submit", (e) => {
    e.preventDefault();
    const login = q("[data-auth-login]").value.trim();
    const pw = q("[data-auth-pw]").value;
    const name = q("[data-auth-name]").value.trim();
    if (mode === "signup" && !name) return say("Skriv dit navn.", "bad");
    if (!login) return say("Skriv din e-mail eller dit brugernavn.", "bad");
    if (mode === "signup" && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(login)) return say("Skriv en gyldig e-mailadresse.", "bad");
    if (!pw) return say("Skriv din adgangskode.", "bad");
    if (mode === "signup" && pw.length < 8) return say("Adgangskoden skal være mindst 8 tegn.", "bad");
    finish(mode === "signup" ? name : login.split("@")[0], mode === "signup" ? "account-new" : "account");
  });
  q("[data-guest]").addEventListener("click", () => finish("Gæst", "guest"));
  q("[data-forgot]").addEventListener("click", () => {
    const v = q("[data-auth-login]").value.trim();
    say(v ? `Hvis ${v} har en konto, sendes et link til at vælge en ny adgangskode.` : "Skriv din e-mail ovenfor og tryk igen.", v ? "" : "warn");
  });
  q("[data-passkey]").addEventListener("click", () => {
    if (window.PublicKeyCredential) say("Adgangsnøgler kan tilføjes, når du er logget ind første gang.");
    else say("Din browser understøtter ikke adgangsnøgler.", "warn");
  });

  // served by a Nattræk server: sign in with the token from the administrator (the local profile is for static hosting)
  detect().then(async (T) => {
    if (!T || T.kind !== "server") return;
    const info = serverInfo();
    if (info.authenticated) { session.set(info.user.name, "server"); if (location.pathname.startsWith("/login")) location.href = "/app/"; return; }
    q("[data-auth-title]").textContent = "Log ind på serveren";
    q("[data-auth-sub]").textContent = "Skriv det token, du har fået af serverens administrator.";
    q("[data-login-label]").textContent = "Token";
    const tok = q("[data-auth-login]");
    tok.type = "password"; tok.autocomplete = "off"; tok.spellcheck = false;
    for (const sel of ["[data-signup-only]", "[data-auth-pw]", "[data-forgot]", "[data-guest]", "[data-passkey]", "[data-to-signup-line]", "[data-to-signin-line]", ".or", ".auth-alt"]) {
      const el = q(sel); if (el) { const box = sel === "[data-auth-pw]" ? el.closest(".field") : el; (box || el).hidden = true; }
    }
    // the desktop app's QR code carries the token in the fragment (never sent to a server); take it and remove it
    const m = location.hash.match(/^#token=([\w.-]+)$/);
    if (m) { tok.value = m[1]; history.replaceState(null, "", location.pathname); }
    q("[data-auth-form]").addEventListener("submit", async (e) => {
      e.preventDefault(); e.stopImmediatePropagation();
      const v = tok.value.trim();
      if (!v) return say("Skriv dit token.", "bad");
      try { const u = await T.login(v); session.set(u.name, "server"); say(`Velkommen, ${u.name}! Åbner analysen …`, "ok"); setTimeout(() => (location.href = "/app/"), 400); }
      catch (err) { say(err.message || "Login mislykkedes", "bad"); }
    }, true);
  });
}
