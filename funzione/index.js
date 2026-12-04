// Funzione "notifiche" del registro chiavi Dag Auto.
// Parte ogni 5 minuti (Cloud Scheduler -> Pub/Sub):
// 1) cerca le consegne entro 24 ore non pronte e mette in coda l'avviso;
// 2) invia notifiche push ed email per tutto ciò che è in coda (collezione notifiche_coda).
const functions = require("@google-cloud/functions-framework");
const admin = require("firebase-admin");
const nodemailer = require("nodemailer");

admin.initializeApp();
const db = admin.firestore();
const SITO = "https://dagauto.github.io/chiavi/";

// Stesso elenco della pagina: chi riceve ogni evento se non ha cambiato le sue preferenze.
const EVENTI = {
  consegna_nuova: ["officina", "preparatore", "backoffice"],
  consegna_fissata: ["officina", "preparatore", "backoffice"],
  consegna_24h: ["officina", "preparatore", "backoffice", "admin"],
  consegna_pronta: ["productexpert", "backoffice"],
  consegna_scadenze: ["officina", "backoffice"],
  consegna_ordine: ["magazzino", "backoffice"],
  consegna_arrivati: ["productexpert", "backoffice"],
  usato_presa: ["usato", "admin"],
  usato_attesa: ["ripristini", "officina"],
  usato_pronta: ["foto", "preparatore"],
  usato_online: ["usato"],
  consegna_omaggio: ["officina", "ripristini", "preparatore", "magazzino"],
};
const ACC_STD = ["chiavi", "giubotto", "prontosoccorso", "gonfiaggio", "portachiavi", "libretto"];
const PREP = ["targata", "lavaggio"];

// Pronta solo con il flag «Preconsegna fatta» messo da preparatore/officina.
function pronta(c) {
  return !!c.pronta;
}

// Data e ora della consegna intese all'ora di Roma.
function quandoRoma(data, ora) {
  const guess = new Date(`${data}T${ora || "09:00"}:00Z`);
  const off = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Rome", timeZoneName: "shortOffset" })
    .formatToParts(guess).find((p) => p.type === "timeZoneName").value; // es. GMT+1
  const m = off.match(/GMT([+-]\d+)(?::(\d+))?/);
  const min = m ? Number(m[1]) * 60 + Math.sign(Number(m[1])) * Number(m[2] || 0) : 60;
  return new Date(guess.getTime() - min * 60000);
}

// Ore lavorative tra due istanti: sabato e domenica (ora di Roma) non contano.
const giornoRoma = (t) => new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Rome", weekday: "short" }).format(new Date(t));
function oreLavorative(from, to) {
  if (to <= from) return (to - from) / 36e5;
  let ms = 0;
  for (let t = from; t < to; t += 15 * 60000) {
    const g = giornoRoma(t);
    if (g !== "Sat" && g !== "Sun") ms += Math.min(15 * 60000, to - t);
  }
  return ms / 36e5;
}

let transport = null;
function mailer() {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASSWORD) return null;
  if (!transport) {
    transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST || "smtps.aruba.it",
      port: Number(process.env.SMTP_PORT || 465),
      secure: true,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD },
    });
  }
  return transport;
}

// Per un evento nuovo che la funzione non conosce ancora valgono i ruoli scritti dalla pagina.
const GESTIONE = ["admin", "backoffice", "usato"];
async function destinatari(evento, ruoliPagina) {
  const ruoli = EVENTI[evento] || (Array.isArray(ruoliPagina) ? ruoliPagina : []);
  const [us, pr] = await Promise.all([db.collection("utenti").get(), db.collection("notifiche_utenti").get()]);
  const pm = new Map(pr.docs.map((d) => [d.id, d.data()]));
  const out = [];
  for (const u of us.docs) {
    const p = pm.get(u.id) || {};
    const scelta = (p.prefs || {})[evento] || {};
    const base = ruoli.includes(u.get("ruolo"));
    const push = scelta.push !== undefined ? scelta.push : base;
    const mail = scelta.email !== undefined ? scelta.email : base;
    if (push || mail) out.push({ email: u.id, ruolo: u.get("ruolo"), push, mail, tokens: p.tokens || [] });
  }
  return out;
}

async function invia(n) {
  const link = SITO + (n.link || "");
  let ds;
  if (n.evento === "test") {
    const p = (await db.doc(`notifiche_utenti/${n.updatedBy}`).get()).data() || {};
    ds = [{ email: n.updatedBy, push: true, mail: true, tokens: p.tokens || [] }];
  } else ds = await destinatari(n.evento, n.ruoli);
  let push = 0, mail = 0;
  for (const d of ds) {
    if (d.push && d.tokens.length) {
      const r = await admin.messaging().sendEachForMulticast({
        tokens: d.tokens,
        data: { title: n.titolo || "Dag Auto Vetture", body: n.testo || "", link, tag: n.evento },
        webpush: { headers: { Urgency: "high", TTL: "86400" }, fcmOptions: { link } },
      });
      push += r.successCount;
      const bad = [];
      r.responses.forEach((x, i) => {
        const code = (x.error && x.error.code) || "";
        if (!x.success && /not-registered|invalid-registration|invalid-argument/.test(code)) bad.push(d.tokens[i]);
      });
      if (bad.length) await db.doc(`notifiche_utenti/${d.email}`).update({ tokens: admin.firestore.FieldValue.arrayRemove(...bad) });
    }
    const m = d.mail && mailer();
    if (m) {
      await m.sendMail({
        from: `"Dag Auto Vetture" <${process.env.SMTP_USER}>`,
        to: d.email,
        subject: n.titolo || "Dag Auto Vetture",
        // I dati riservati (es. carico fiscale) vanno solo nella mail e solo a chi e' della gestione.
        text: `${n.testo || ""}${n.riservato && GESTIONE.includes(d.ruolo) ? "\n" + n.riservato : ""}\n\nApri il registro: ${link}\n\nPer cambiare quali avvisi ricevere: Altro → Notifiche nel registro.`,
      });
      mail++;
    }
  }
  return { push, mail };
}

async function controllo24h() {
  const now = Date.now();
  const snap = await db.collection("consegne").where("stato", "in", ["fissata", "richiesta"]).get();
  for (const doc of snap.docs) {
    const c = doc.data();
    if (!c.data || c.avviso24h || pronta(c)) continue;
    const fine = quandoRoma(c.data, c.ora).getTime();
    if (fine - now > 7 * 864e5) continue;
    const h = oreLavorative(now, fine);
    if (h < 24 && h > -3) {
      const sigla = `${{ BLU: "N", ROSSO: "U", VERDE: "V" }[c.colore] || "?"}.${c.numero}`;
      await db.collection("notifiche_coda").add({
        evento: "consegna_24h",
        titolo: `Consegna ${sigla}: meno di 24 ore lavorative, non pronta`,
        testo: `${c.cliente || "Cliente"} · ${c.modello || ""} · ${c.data.split("-").reverse().join("/")} ore ${c.ora || "--:--"}. Completa la preparazione.`,
        link: "#consegne",
        inviata: false,
        ts: now,
      });
      await doc.ref.update({ avviso24h: true });
    }
  }
}

// Revisione scaduta alla data di consegna o in scadenza entro 30 giorni (dalla scheda usato con la stessa targa o telaio).
const norm = (s) => String(s ?? "").toUpperCase().replace(/[\s\-.]/g, "");
function scadData(s) {
  s = String(s || "").trim(); let m;
  if ((m = s.match(/^(\d{4})-(\d{2})-(\d{2})/))) return `${m[1]}-${m[2]}-${m[3]}`;
  if ((m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/))) { let y = +m[3]; if (y < 100) y += 2000; return `${y}-${String(m[2]).padStart(2, "0")}-${String(m[1]).padStart(2, "0")}`; }
  if ((m = s.match(/^(\d{1,2})[/.-](\d{4})$/))) { const y = +m[2], mo = +m[1]; return `${y}-${String(mo).padStart(2, "0")}-${String(new Date(y, mo, 0).getDate()).padStart(2, "0")}`; }
  return "";
}
async function controlloScadenze() {
  const snap = await db.collection("consegne").where("stato", "in", ["fissata", "richiesta"]).get();
  const daFare = snap.docs.filter((d) => !d.data().avvisoScad);
  if (!daFare.length) return;
  const usati = (await db.collection("usato").get()).docs.map((d) => d.data()).filter((u) => !u.deleted);
  const oggi = new Date().toISOString().slice(0, 10);
  for (const doc of daFare) {
    const c = doc.data();
    const t = norm(c.targa), v = norm(c.telaio);
    const u = usati.find((x) => (t && norm(x.targa) === t) || (v && norm(x.telaio) === v));
    if (!u) continue;
    const rif = c.data || oggi;
    const lim = new Date(rif + "T12:00:00Z"); lim.setUTCDate(lim.getUTCDate() + 30);
    const fine = lim.toISOString().slice(0, 10);
    const sc = [["scadRevisione", "revisione"]]
      .map(([k, l]) => [l, scadData(u[k])]).filter(([, d]) => d && d <= fine)
      .map(([l, d]) => `${l} ${d < rif ? (l === "bollo" ? "scaduto" : "scaduta") : "in scadenza"} il ${d.split("-").reverse().join("/")}`);
    if (!sc.length) continue;
    const sigla = `${{ BLU: "N", ROSSO: "U", VERDE: "V" }[c.colore] || "?"}.${c.numero}`;
    await db.collection("notifiche_coda").add({
      evento: "consegna_scadenze",
      titolo: `Consegna ${sigla}: ${sc.join(", ")}`,
      testo: `${c.cliente || "Cliente"} · ${c.targa || c.modello || ""}${c.data ? " · consegna il " + c.data.split("-").reverse().join("/") : ""}. Controlla e rinnova prima della consegna.`,
      link: "#consegne",
      inviata: false,
      ts: Date.now(),
    });
    await doc.ref.update({ avvisoScad: true });
  }
}

// ===== Usato online sul sito dagauto.eu (GestionaleAuto pubblica lì le stesse vetture di AutoScout) =====
// Una volta al giorno dalle 8 (ora di Roma), oppure quando la gestione preme «Controlla adesso» nella tab Usato.
// Il sito non mostra la targa: le vetture si abbinano per km (scarto massimo 2% o 500 km) e anno di immatricolazione.
const SITO_WEB = "https://www.dagauto.eu";
const oraRoma = () => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Rome", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { giorno: `${p.year}-${p.month}-${p.day}`, ora: Number(p.hour) };
};
const testoHtml = (h) => h.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ")
  .replace(/&nbsp;|&#160;/g, " ").replace(/&euro;|&#8364;/g, "€").replace(/&#8211;|&#8212;/g, "-").replace(/&amp;/g, "&").replace(/&#\d+;/g, "").replace(/\s+/g, " ");
const intero = (s) => Number(String(s || "").replace(/\./g, "")) || 0;
async function leggiSito() {
  const vv = [];
  for (let pag = 1; pag <= 5; pag++) {
    const r = await fetch(`${SITO_WEB}/wp-json/wp/v2/veicolo?per_page=100&page=${pag}`, { headers: { "User-Agent": "DagAutoVetture/1.0" } });
    if (!r.ok) { if (pag === 1) throw new Error(`Sito: risposta ${r.status}`); break; }
    const j = await r.json(); vv.push(...j);
    if (pag >= Number(r.headers.get("x-wp-totalpages") || 1)) break;
  }
  const out = [];
  for (let i = 0; i < vv.length; i += 5) {
    await Promise.all(vv.slice(i, i + 5).map(async (v) => {
      const titolo = testoHtml((v.title && v.title.rendered) || "").trim();
      try {
        const h = await (await fetch(v.link, { headers: { "User-Agent": "DagAutoVetture/1.0" } })).text();
        const t = testoHtml(h.slice(Math.max(0, h.indexOf("<body"))));
        out.push({ titolo, link: v.link, dal: String(v.date || "").slice(0, 10),
          km: intero((t.match(/Chilometri\s*([\d.]+)\s*km/i) || [])[1]),
          imm: (t.match(/Immatricolazione\s*(\d{2}\/\d{4})/i) || [])[1] || "",
          prezzo: intero((t.match(/€\s*([\d.]+)/) || [])[1]) });
      } catch (e) { out.push({ titolo, link: v.link, dal: String(v.date || "").slice(0, 10), km: 0, imm: "", prezzo: 0 }); }
    }));
  }
  return out;
}
const kmApp = (u) => intero(String(u.km ?? "").replace(/[^\d]/g, ""));
const annoApp = (u) => (String(u.immatricolazione || "").match(/(19|20)\d{2}/) || [])[0] || "";
function abbinaSito(sito, usati) {
  // Coppie possibili (vettura del sito, scheda dell'app), dalla più vicina; prima le schede ancora attive, poi quelle uscite.
  const coppie = [];
  sito.forEach((s, i) => {
    if (!s.km) return;
    const anno = (s.imm.split("/")[1] || "");
    for (const [id, u] of usati) {
      const k = kmApp(u); if (!k) continue;
      const d = Math.abs(k - s.km); if (d > Math.max(500, s.km * 0.02)) continue;
      const a = annoApp(u); if (anno && a && a !== anno) continue;
      const marca = String(u.marca || "").split(/[\s-]/)[0].toUpperCase();
      if (marca && marca !== "MERCEDES" && !s.titolo.toUpperCase().includes(marca)) continue;
      coppie.push({ i, id, d: d + (u.deleted ? 1e7 : 0) });
    }
  });
  coppie.sort((a, b) => a.d - b.d);
  const presi = new Set(), usate = new Set(), abbinate = {};
  for (const c of coppie) {
    if (presi.has(c.i) || usate.has(c.id)) continue;
    presi.add(c.i); usate.add(c.id); abbinate[c.id] = sito[c.i];
  }
  return { abbinate, nonAbbinati: sito.filter((_, i) => !presi.has(i)) };
}
const IN_VENDITA_U = ["pronta", "foto", "pubblicata"];
async function controlloSito() {
  const ref = db.doc("sito_usato/stato");
  const [st, rq] = await Promise.all([ref.get(), db.doc("sito_usato/richiesta").get()]);
  const s = st.data() || {}, r = rq.data() || {}, { giorno, ora } = oraRoma();
  const richiesto = r.ts && r.ts > (s.ts || 0);
  const giornaliero = ora >= 8 && s.giorno !== giorno;
  if (!richiesto && !giornaliero) return;
  try {
    const sito = await leggiSito();
    const usati = (await db.collection("usato").get()).docs.map((d) => [d.id, d.data()]);
    const { abbinate, nonAbbinati } = abbinaSito(sito, usati);
    await ref.set({ ts: Date.now(), giorno: giornaliero ? giorno : (s.giorno || ""), da: richiesto ? (r.updatedBy || "") : "automatico", veicoli: sito.length, abbinate, nonAbbinati, errore: "" });
    if (!giornaliero) return;
    // Avviso del mattino al responsabile usato: pronte o pubblicate nell'app da più di 5 giorni ma non online.
    const lim = new Date(Date.now() - 5 * 864e5).toISOString().slice(0, 10);
    const ritardo = usati.filter(([id, u]) => !u.deleted && IN_VENDITA_U.includes(u.stato) && !abbinate[id])
      .filter(([, u]) => { const d = (u.date || {}).pronta || (u.date || {})[u.stato] || ""; return d && d <= lim; });
    const uscite = usati.filter(([id, u]) => u.deleted && abbinate[id]);
    if (ritardo.length || uscite.length) {
      const righe = [
        ...ritardo.map(([id, u]) => `${u.targa || id} ${u.modello || ""}: ${u.stato === "pubblicata" ? "segnata pubblicata" : u.stato === "foto" ? "foto fatte" : "pronta"} ma non online`),
        ...uscite.map(([id, u]) => `${u.targa || id} ${u.modello || ""}: uscita dall'app ma ancora online`),
      ];
      await db.collection("notifiche_coda").add({
        evento: "usato_online",
        titolo: `Usato online: ${ritardo.length ? ritardo.length + " non online" : ""}${ritardo.length && uscite.length ? ", " : ""}${uscite.length ? uscite.length + " da togliere" : ""}`,
        testo: righe.slice(0, 15).join("\n") + (righe.length > 15 ? `\n…e altre ${righe.length - 15}` : ""),
        link: "#usato", ruoli: EVENTI.usato_online, inviata: false, ts: Date.now(),
      });
    }
  } catch (e) {
    console.error("Controllo sito", e);
    await ref.set({ ts: Date.now(), giorno: giornaliero ? giorno : (s.giorno || ""), errore: String(e && e.message || e) }, { merge: true });
  }
}

functions.cloudEvent("elabora", async () => {
  await controllo24h();
  try { await controlloScadenze(); } catch (e) { console.error("Controllo scadenze", e); }
  try { await controlloSito(); } catch (e) { console.error("Controllo sito", e); }
  const q = await db.collection("notifiche_coda").where("inviata", "==", false).limit(50).get();
  for (const d of q.docs) {
    try {
      const r = await invia(d.data());
      await d.ref.update({ inviata: true, inviataIl: Date.now(), ...r });
    } catch (e) {
      console.error("Invio non riuscito", d.id, e);
      await d.ref.update({ inviata: true, inviataIl: Date.now(), errore: String(e && e.message || e) });
    }
  }
});
