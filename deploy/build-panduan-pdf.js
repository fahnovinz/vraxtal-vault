/**
 * VRAXTAL VAULT â€” PDF Induk
 * Layout: setiap BAB / gambar / blok besar UTUH di satu halaman.
 * Kalau tidak muat â†’ page break baru (bukan potong di tengah).
 */
const fs = require("fs");
const path = require("path");
const {
  Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell,
  ImageRun, Header, Footer, AlignmentType, HeadingLevel, BorderStyle,
  WidthType, ShadingType, PageNumber, PageBreak, LevelFormat, VerticalAlign,
} = require("docx");

const OUT_DIR = __dirname;
const ASSETS = path.join(__dirname, "pdf-assets");
const MASTER = "VRAXTAL-VAULT-PANDUAN-INDUK";
const A4_W = 11906;
const A4_H = 16838;
// Margin lebih longgar supaya header/footer tidak nabrak konten
const MARGIN = { top: 900, right: 800, bottom: 900, left: 800 };
const CONTENT_W = A4_W - MARGIN.left - MARGIN.right; // 10306

const C = {
  navy: "0B1F3A", blue: "1A56A0", cyan: "0E7490",
  green: "166534", greenBg: "DCFCE7",
  red: "991B1B", redBg: "FEE2E2",
  orange: "9A3412", orangeBg: "FFEDD5",
  gray: "374151",
  codeBg: "1E293B", codeFg: "E2E8F0",
  white: "FFFFFF", border: "CBD5E1", headBg: "0B1F3A", altRow: "F8FAFC",
};

const thin = { style: BorderStyle.SINGLE, size: 4, color: C.border };
const borders = { top: thin, bottom: thin, left: thin, right: thin };

function loadImg(name) {
  return fs.readFileSync(path.join(ASSETS, name));
}

function pageBreak() {
  return new Paragraph({ children: [new PageBreak()] });
}

function spacer(after = 80) {
  return new Paragraph({ spacing: { after }, children: [] });
}

function p(text, opts = {}) {
  return new Paragraph({
    spacing: { after: opts.after ?? 90, before: opts.before ?? 0 },
    alignment: opts.align,
    keepLines: true,
    children: [
      new TextRun({
        text,
        font: opts.mono ? "Consolas" : "Arial",
        size: opts.size || 19,
        bold: opts.bold,
        italics: opts.italics,
        color: opts.color || C.gray,
      }),
    ],
  });
}

/** Judul H1 â€” opsional pageBreakBefore */
function h1(text, { newPage = false } = {}) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_1,
    pageBreakBefore: newPage,
    keepNext: true,
    keepLines: true,
    spacing: { before: newPage ? 0 : 160, after: 120 },
    border: { bottom: { style: BorderStyle.SINGLE, size: 10, color: C.blue, space: 4 } },
    children: [new TextRun({ text, bold: true, size: 26, font: "Arial", color: C.navy })],
  });
}

function h2(text, { newPage = false } = {}) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_2,
    pageBreakBefore: newPage,
    keepNext: true,
    keepLines: true,
    spacing: { before: newPage ? 0 : 160, after: 80 },
    children: [new TextRun({ text, bold: true, size: 22, font: "Arial", color: C.blue })],
  });
}

function h3(text) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_3,
    keepNext: true,
    keepLines: true,
    spacing: { before: 120, after: 60 },
    children: [new TextRun({ text, bold: true, size: 20, font: "Arial", color: C.cyan })],
  });
}

function bullet(text, ref = "bullets") {
  return new Paragraph({
    numbering: { reference: ref, level: 0 },
    spacing: { after: 40 },
    keepLines: true,
    children: [new TextRun({ text, font: "Arial", size: 18, color: C.gray })],
  });
}

function num(text, ref = "nums") {
  return new Paragraph({
    numbering: { reference: ref, level: 0 },
    spacing: { after: 40 },
    keepLines: true,
    children: [new TextRun({ text, font: "Arial", size: 18, color: C.gray })],
  });
}

/** Blok kode â€” baris tabel tidak di-split (cantSplit) */
function codeBlock(lines, { newPage = false } = {}) {
  const arr = Array.isArray(lines) ? lines : String(lines).split("\n");
  // Code panjang (>10 baris) otomatis mulai halaman baru biar tidak kepotong
  const forcePage = newPage || arr.length > 10;
  const out = [];
  if (forcePage) out.push(pageBreak());
  out.push(
    new Table({
      width: { size: CONTENT_W, type: WidthType.DXA },
      columnWidths: [CONTENT_W],
      rows: [
        new TableRow({
          cantSplit: true,
          children: [
            new TableCell({
              borders: {
                top: { style: BorderStyle.SINGLE, size: 4, color: C.codeBg },
                bottom: { style: BorderStyle.SINGLE, size: 4, color: C.codeBg },
                left: { style: BorderStyle.SINGLE, size: 4, color: C.codeBg },
                right: { style: BorderStyle.SINGLE, size: 4, color: C.codeBg },
              },
              width: { size: CONTENT_W, type: WidthType.DXA },
              shading: { fill: C.codeBg, type: ShadingType.CLEAR },
              margins: { top: 80, bottom: 80, left: 120, right: 120 },
              children: arr.map(
                (line) =>
                  new Paragraph({
                    spacing: { after: 12 },
                    keepLines: true,
                    children: [
                      new TextRun({
                        text: line.length ? line : " ",
                        font: "Consolas",
                        size: 14,
                        color: C.codeFg,
                      }),
                    ],
                  })
              ),
            }),
          ],
        }),
      ],
    })
  );
  out.push(spacer(100));
  return out;
}

function callout(title, body, kind = "info") {
  const map = {
    info: { bg: "E0F2FE", border: C.blue, titleC: C.blue },
    warn: { bg: C.orangeBg, border: "EA580C", titleC: C.orange },
    danger: { bg: C.redBg, border: C.red, titleC: C.red },
    ok: { bg: C.greenBg, border: C.green, titleC: C.green },
  };
  const m = map[kind] || map.info;
  const bodyLines = Array.isArray(body) ? body : [body];
  return [
    new Table({
      width: { size: CONTENT_W, type: WidthType.DXA },
      columnWidths: [CONTENT_W],
      rows: [
        new TableRow({
          cantSplit: true,
          children: [
            new TableCell({
              borders: {
                top: { style: BorderStyle.SINGLE, size: 4, color: m.border },
                bottom: { style: BorderStyle.SINGLE, size: 4, color: m.border },
                left: { style: BorderStyle.SINGLE, size: 20, color: m.border },
                right: { style: BorderStyle.SINGLE, size: 4, color: m.border },
              },
              width: { size: CONTENT_W, type: WidthType.DXA },
              shading: { fill: m.bg, type: ShadingType.CLEAR },
              margins: { top: 70, bottom: 70, left: 120, right: 120 },
              children: [
                new Paragraph({
                  spacing: { after: 40 },
                  keepLines: true,
                  children: [new TextRun({ text: title, bold: true, size: 18, font: "Arial", color: m.titleC })],
                }),
                ...bodyLines.map(
                  (t) =>
                    new Paragraph({
                      spacing: { after: 24 },
                      keepLines: true,
                      children: [new TextRun({ text: t, size: 16, font: "Arial", color: C.gray })],
                    })
                ),
              ],
            }),
          ],
        }),
      ],
    }),
    spacer(100),
  ];
}

function cell(text, w, opts = {}) {
  return new TableCell({
    borders,
    width: { size: w, type: WidthType.DXA },
    shading: {
      fill: opts.head ? C.headBg : opts.alt ? C.altRow : C.white,
      type: ShadingType.CLEAR,
    },
    margins: { top: 48, bottom: 48, left: 64, right: 64 },
    verticalAlign: VerticalAlign.CENTER,
    children: [
      new Paragraph({
        keepLines: true,
        children: [
          new TextRun({
            text: String(text),
            font: opts.mono ? "Consolas" : "Arial",
            size: opts.size || 14,
            bold: opts.head || opts.bold,
            color: opts.head ? C.white : opts.color || C.gray,
          }),
        ],
      }),
    ],
  });
}

function table(headers, rows, colWs) {
  const widths = [...(colWs || headers.map(() => Math.floor(CONTENT_W / headers.length)))];
  let sum = widths.reduce((a, b) => a + b, 0);
  if (sum !== CONTENT_W) widths[widths.length - 1] += CONTENT_W - sum;
  return [
    new Table({
      width: { size: CONTENT_W, type: WidthType.DXA },
      columnWidths: widths,
      rows: [
        new TableRow({
          cantSplit: true,
          tableHeader: true,
          children: headers.map((h, i) => cell(h, widths[i], { head: true, size: 14 })),
        }),
        ...rows.map(
          (row, ri) =>
            new TableRow({
              cantSplit: true,
              children: row.map((c, i) => {
                const o = c && typeof c === "object";
                return cell(o ? c.t : c, widths[i], {
                  alt: ri % 2 === 1,
                  mono: o && c.mono,
                  bold: o && c.bold,
                  color: o && c.color,
                  size: 13,
                });
              }),
            })
        ),
      ],
    }),
    spacer(100),
  ];
}

/**
 * Halaman khusus HANYA untuk gambar (utuh, tidak kepotong).
 * Layout: judul kecil + gambar + caption. Tidak ada konten lain.
 */
function figurePage(figNo, title, fileName, widthPx, heightPx, caption) {
  return [
    pageBreak(),
    new Paragraph({
      spacing: { after: 120 },
      keepNext: true,
      keepLines: true,
      children: [
        new TextRun({ text: `GAMBAR ${figNo}`, bold: true, size: 16, font: "Arial", color: "7DD3FC" }),
      ],
    }),
    new Paragraph({
      spacing: { after: 160 },
      keepNext: true,
      keepLines: true,
      children: [
        new TextRun({ text: title, bold: true, size: 24, font: "Arial", color: C.navy }),
      ],
    }),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 80, after: 120 },
      keepNext: true,
      keepLines: true,
      children: [
        new ImageRun({
          type: "jpg",
          data: loadImg(fileName),
          transformation: { width: widthPx, height: heightPx },
          altText: { title, description: caption || title, name: title },
        }),
      ],
    }),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { before: 80, after: 40 },
      keepLines: true,
      children: [
        new TextRun({
          text: caption || title,
          italics: true,
          size: 15,
          font: "Arial",
          color: "64748B",
        }),
      ],
    }),
    p("â†’ Lanjut di halaman berikutnya.", { size: 15, italics: true, color: "94A3B8", align: AlignmentType.CENTER }),
  ];
}

/** Banner awal BAB â€” selalu di halaman baru, hanya banner (+ opsional intro pendek) */
function babStart(no, title, subtitle, introLines = []) {
  const items = [
    pageBreak(),
    new Table({
      width: { size: CONTENT_W, type: WidthType.DXA },
      columnWidths: [CONTENT_W],
      rows: [
        new TableRow({
          cantSplit: true,
          children: [
            new TableCell({
              borders: {
                top: { style: BorderStyle.SINGLE, size: 4, color: C.navy },
                bottom: { style: BorderStyle.SINGLE, size: 4, color: C.navy },
                left: { style: BorderStyle.SINGLE, size: 4, color: C.navy },
                right: { style: BorderStyle.SINGLE, size: 4, color: C.navy },
              },
              width: { size: CONTENT_W, type: WidthType.DXA },
              shading: { fill: C.navy, type: ShadingType.CLEAR },
              margins: { top: 140, bottom: 140, left: 160, right: 160 },
              children: [
                new Paragraph({
                  keepLines: true,
                  children: [
                    new TextRun({ text: `BAB ${no}`, bold: true, size: 18, font: "Arial", color: "7DD3FC" }),
                  ],
                }),
                new Paragraph({
                  spacing: { before: 50 },
                  keepLines: true,
                  children: [
                    new TextRun({ text: title, bold: true, size: 30, font: "Arial", color: C.white }),
                  ],
                }),
                ...(subtitle
                  ? [
                      new Paragraph({
                        spacing: { before: 50 },
                        keepLines: true,
                        children: [
                          new TextRun({ text: subtitle, size: 16, font: "Arial", color: "94A3B8" }),
                        ],
                      }),
                    ]
                  : []),
              ],
            }),
          ],
        }),
      ],
    }),
    spacer(160),
  ];
  for (const line of introLines) {
    items.push(p(line));
  }
  return items;
}

/** BAGIAN besar selalu halaman baru */
function bagian(title) {
  return h2(title, { newPage: true });
}

function flat(...chunks) {
  const out = [];
  for (const c of chunks) {
    if (Array.isArray(c)) out.push(...c);
    else if (c) out.push(c);
  }
  return out;
}

async function main() {
  const children = flat(
    // ========== COVER (halaman 1, utuh) ==========
    spacer(360),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      keepLines: true,
      children: [new TextRun({ text: "VRAXTAL VAULT", bold: true, size: 48, font: "Arial", color: C.navy })],
    }),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 60 },
      keepLines: true,
      children: [new TextRun({ text: "PANDUAN INDUK LENGKAP", bold: true, size: 32, font: "Arial", color: C.blue })],
    }),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 200 },
      keepLines: true,
      children: [
        new TextRun({
          text: "Maintenance Â· Troubleshooting Â· Backup Â· Cloudflare Â· VPS Â· 2FA",
          size: 17,
          font: "Arial",
          color: C.gray,
        }),
      ],
    }),
    callout("Satu file untuk semua", [
      "PDF INDUK: semua materi digabung jadi BAB 0â€“11.",
      "Aturan layout: gambar & blok penting TIDAK dipotong antar halaman.",
      "Kalau tidak muat â†’ langsung halaman baru.",
    ], "info"),
    table(
      ["Item", "Nilai"],
      [
        ["Domain vault", { t: "https://vault.vraxtal.site", mono: true }],
        ["Domain gallery", { t: "https://gallery.vraxtal.site", mono: true }],
        ["IP VPS", { t: "(lihat ~/.ssh/config Host vault)", mono: true }],
        ["SSH", { t: "ssh vault", mono: true }],
        ["App VPS", { t: "/opt/brankas", mono: true }],
        ["Tunnel", { t: "/etc/cloudflared/config.yml", mono: true }],
        ["Versi", "Juli 2026 â€” PDF Induk v2 (layout rapi)"],
      ],
      [2600, CONTENT_W - 2600]
    ),
    callout("3 ATURAN EMAS", [
      "1. Setelah restart brankas / reboot â†’ SELALU login ulang di browser.",
      "2. secrets.json = NYAWA vault. Backup offline. Jangan dihapus.",
      "3. Domain error (502/1033)? Cek tunnel dulu, baru app.",
    ], "warn"),

    // ========== BAB 0 ==========
    babStart("0", "Cara pakai & Daftar BAB", "Navigasi dokumen induk", [
      "Baca tabel di bawah. Pilih situasi kamu â†’ buka BAB yang disebut.",
    ]),
    h2("0.1 Kapan buka bab mana"),
    table(
      ["Situasi kamu", "Buka BAB"],
      [
        ["Rutin cek sehat", "BAB 2"],
        ["Vault tidak buka / 502 / 1033", "BAB 3A"],
        ["Salah password / 2FA", "BAB 3B + BAB 6"],
        ["File terkunci setelah restart", "BAB 3C"],
        ["Upload macet", "BAB 3D"],
        ["Backup / restore", "BAB 4"],
        ["Tunnel / DNS Cloudflare", "BAB 5"],
        ["Ganti password / 2FA darurat", "BAB 6"],
        ["RAM / disk / update VPS", "BAB 7"],
        ["Perintah siap salin", "BAB 8"],
        ["Deploy kode baru", "BAB 9"],
        ["Checklist & larangan", "BAB 10"],
        ["Lokasi file laptop / INZ", "BAB 11"],
      ],
      [5200, CONTENT_W - 5200]
    ),

    // Daftar BAB di halaman terpisah supaya tabel tidak kepotong dengan cover
    bagian("0.2 Daftar BAB lengkap"),
    table(
      ["BAB", "Judul", "Isi singkat"],
      [
        ["0", "Cara pakai", "Navigasi"],
        ["1", "Peta sistem", "Service, alur, folder"],
        ["2", "Cek harian", "5 menit health check"],
        ["3", "Troubleshooting", "Gejala Aâ€“G"],
        ["4", "Backup & Restore", "Wajib + cron + restore"],
        ["5", "Cloudflare Tunnel", "config, DNS, credentials"],
        ["6", "Enkripsi Â· Pass Â· 2FA", "Keamanan vault"],
        ["7", "Maintenance VPS", "Update, RAM, disk"],
        ["8", "Kit Aâ€“G", "Perintah siap salin"],
        ["9", "Deploy kode", "Update dari laptop"],
        ["10", "Kamus Â· JANGAN", "Checklist bulanan"],
        ["11", "Lampiran", "Path offline"],
      ],
      [900, 3200, CONTENT_W - 4100]
    ),
    callout("Aturan baca", [
      "Satu langkah gagal â†’ STOP, baca ulang.",
      "Blok gelap = salin ke terminal.",
      "Setiap GAMBAR ada di halaman sendiri (utuh).",
    ], "ok"),

    // ========== BAB 1 ==========
    babStart("1", "Peta sistem", "Service, alur, folder kritis", [
      "Pahami dulu sebelum troubleshooting. Port 127.0.0.1 = hanya dari dalam VPS.",
    ]),
    h2("1.1 Service di VPS"),
    table(
      ["Service", "Fungsi", "Port lokal", "Domain"],
      [
        [{ t: "brankas", mono: true, bold: true }, "VRAXTAL VAULT", { t: "127.0.0.1:3002", mono: true }, "vault.vraxtal.site"],
        [{ t: "foto-gallery", mono: true }, "Galeri foto", { t: "127.0.0.1:3001", mono: true }, "gallery.vraxtal.site"],
        [{ t: "cloudflared-inz", mono: true }, "Tunnel Cloudflare", "â€”", "jembatan domain"],
        [{ t: "inz-chatbot", mono: true }, "SUDAH DIHAPUS", "â€”", "archive laptop"],
      ],
      [2200, 2600, 2600, CONTENT_W - 7400]
    ),
    callout("Port 127.0.0.1 = aman by design", [
      "App tidak dibuka langsung ke internet. Publik lewat Cloudflare Tunnel.",
      "JANGAN buka port 3001/3002 ke 0.0.0.0.",
    ], "ok"),

    // Gambar 1.1 â€” halaman utuh
    figurePage(
      "1.1",
      "Alur akses vault",
      "diagram-access-flow.jpg",
      540,
      304,
      "Browser â†’ Cloudflare â†’ Tunnel â†’ brankas :3002 â†’ file VXT1"
    ),

    bagian("1.2 Gejala jika komponen mati"),
    table(
      ["Yang mati", "Gejala di browser"],
      [
        ["VPS / SSH gagal", "Timeout total"],
        ["cloudflared mati", "502 / 530 / Error 1033"],
        ["brankas mati", "Tunnel OK, vault error"],
        ["Password / 2FA salah", "Login muncul, gagal masuk"],
        ["Baru restart service", "Login OK tapi file aneh â†’ login ulang"],
      ],
      [3600, CONTENT_W - 3600]
    ),

    bagian("1.3 Folder kritis di VPS"),
    table(
      ["Path", "Isi", "Kritis?"],
      [
        [{ t: "/opt/brankas/data/secrets.json", mono: true }, "Password + kunci file", { t: "PALING KRITIS", bold: true, color: C.red }],
        [{ t: "/opt/brankas/data/brankas.db", mono: true }, "Database / indeks", { t: "Kritis", bold: true, color: C.orange }],
        [{ t: "/opt/brankas/data/files/", mono: true }, "File terenkripsi VXT1", { t: "Kritis", bold: true, color: C.orange }],
        [{ t: "/opt/brankas/backups/", mono: true }, "Backup harian", "Penting"],
        [{ t: "/etc/cloudflared/", mono: true }, "Config + credentials", { t: "Kritis tunnel", bold: true, color: C.orange }],
      ],
      [4400, 3000, CONTENT_W - 7400]
    ),

    bagian("1.4 Masuk VPS dari Windows"),
    p("Buka PowerShell di laptop, lalu jalankan:"),
    ...codeBlock([
      "ssh vault",
      "",
      "# Berhasil = prompt mirip:",
      "root@nama-vps:~#",
    ], { newPage: false }),
    p("Kalau IP berubah: cek panel provider, update cover dokumen ini."),

    // ========== BAB 2 ==========
    babStart("2", "Cek kesehatan harian", "5 menit Â· 1â€“2Ã— seminggu", [
      "Jalankan perintah di bawah SETELAH SSH ke VPS. Cocokkan dengan tabel sehat.",
    ]),
    h2("2.1 Perintah berurutan"),
    ...codeBlock([
      "# 1) Service hidup?",
      "systemctl is-active brankas cloudflared-inz foto-gallery",
      "",
      "# 2) RAM & load",
      "free -h",
      "uptime",
      "",
      "# 3) Disk",
      "df -h /",
      "",
      "# 4) Vault merespons?",
      "curl -sS http://127.0.0.1:3002/api/ping",
      "",
      "# 5) Log error",
      "journalctl -u brankas -n 50 --no-pager",
      "",
      "# 6) Script otomatis",
      "bash /opt/brankas/deploy/check-vps.sh",
    ]),

    figurePage(
      "2.1",
      "Contoh terminal sistem SEHAT",
      "example-health-check.jpg",
      520,
      292,
      "active + ping ok + disk longgar = sehat"
    ),

    bagian("2.2 Tabel hasil sehat"),
    table(
      ["Cek", "Harus kira-kira"],
      [
        ["brankas / cloudflared / gallery", "active"],
        ["curl /api/ping", '{ "ok": true, "service": "brankas" }'],
        ["Disk Use%", "di bawah ~85%"],
        ["RAM available", "ideal > 150â€“200 MB"],
        ["Browser vault", "login + file terbuka"],
      ],
      [4200, CONTENT_W - 4200]
    ),

    // ========== BAB 3 ==========
    babStart("3", "Troubleshooting", "Pilih gejala Aâ€“G Â· ikuti langkah", [
      "Mulai dari flowchart (halaman berikutnya), lalu buka BAGIAN gejala yang cocok.",
    ]),

    figurePage(
      "3.1",
      "Flowchart: Vault tidak buka?",
      "diagram-troubleshoot.jpg",
      340,
      453,
      "Ikuti panah dari atas sampai ketemu solusi. Detail di BAGIAN 3Aâ€“3G."
    ),

    bagian("3.0 Alur keputusan (teks)"),
    ...codeBlock([
      "Vault tidak buka?",
      "â”‚",
      "â”œâ”€ SSH gagal? â†’ Panel provider (3F)",
      "â”œâ”€ SSH OK",
      "â”‚   â”œâ”€ cloudflared mati? â†’ restart tunnel (3A)",
      "â”‚   â”œâ”€ brankas mati? â†’ restart vault",
      "â”‚   â”œâ”€ curl :3002 gagal? â†’ journalctl -u brankas",
      "â”‚   â””â”€ curl OK, domain error? â†’ DNS / config.yml",
      "â””â”€ Login page muncul",
      "    â”œâ”€ Password/2FA? â†’ 3B",
      "    â”œâ”€ File error? â†’ 3C",
      "    â””â”€ Upload macet? â†’ 3D",
    ]),

    // --- 3A ---
    bagian("BAGIAN 3A â€” Timeout / 502 / 530 / Error 1033"),
    p("Masalah di jaringan, VPS, tunnel, atau app â€” BUKAN password."),
    h3("A1. Cek SSH"),
    ...codeBlock(["ssh vault"], { newPage: false }),
    table(
      ["Hasil", "Arti", "Lanjut"],
      [
        ["Masuk", "VPS hidup", "A2"],
        ["Timeout", "VPS mati / IP salah", "Panel provider"],
        ["Permission denied", "Password/key salah", "Reset di provider"],
      ],
      [2800, 3600, CONTENT_W - 6400]
    ),

    h2("A2â€“A3. Tunnel & vault lokal", { newPage: true }),
    h3("A2. Cek & restart tunnel"),
    ...codeBlock([
      "systemctl status cloudflared-inz --no-pager",
      "systemctl restart cloudflared-inz",
      "journalctl -u cloudflared-inz -n 40 --no-pager",
    ], { newPage: false }),
    h3("A3. Cek vault lokal (tanpa Cloudflare)"),
    ...codeBlock([
      "systemctl status brankas --no-pager",
      "curl -sS http://127.0.0.1:3002/api/ping",
    ], { newPage: false }),
    table(
      ["Ping lokal", "Tunnel", "Kesimpulan"],
      [
        ["OK", "Mati", "Perbaiki tunnel saja"],
        ["Gagal", "Hidup", "Perbaiki brankas"],
        ["Gagal", "Mati", "Restart keduanya (BAB 8 Kit B)"],
        ["OK", "Hidup", "Cek DNS / config.yml"],
      ],
      [2200, 2200, CONTENT_W - 4400]
    ),

    h2("A4â€“A6. Config, Dashboard, restart penuh", { newPage: true }),
    h3("A4. Config tunnel"),
    ...codeBlock([
      "cat /etc/cloudflared/config.yml",
      "",
      "ingress:",
      "  - hostname: vault.vraxtal.site",
      "    service: http://127.0.0.1:3002",
      "  - hostname: gallery.vraxtal.site",
      "    service: http://127.0.0.1:3001",
      "  - service: http_status:404",
    ], { newPage: false }),
    callout("Aturan config.yml", [
      "Baris TERAKHIR wajib catch-all http_status:404",
      "Setelah edit: systemctl restart cloudflared-inz",
    ], "warn"),
    h3("A5. Cloudflare Dashboard"),
    num("Login dash.cloudflare.com"),
    num("Zero Trust â†’ Networks â†’ Tunnels â†’ status Healthy"),
    num("DNS: vault & gallery = CNAME ke tunnel, Proxied (oranye)"),
    h3("A6. Restart stack penuh"),
    ...codeBlock([
      "systemctl restart brankas",
      "systemctl restart cloudflared-inz",
      "curl -sS http://127.0.0.1:3002/api/ping; echo",
      "# Browser: LOGIN ULANG",
    ], { newPage: false }),

    // --- 3B ---
    bagian("BAGIAN 3B â€” WRONG CREDENTIALS / gagal login"),
    num("Cek Caps Lock / layout / password manager"),
    num("2FA: popup VRAXTAL AUTHORIZATION â†’ VRAXTAL CODE 6 digit"),
    num("Jam HP otomatis (TOTP sensitif Â±30 detik)"),
    num("Rate limit: tunggu 15 menit, atau bersihkan:"),
    ...codeBlock([
      "cd /opt/brankas",
      "sudo -u brankas node -e \"",
      "const Database=require('better-sqlite3');",
      "const db=new Database('data/brankas.db');",
      "db.prepare(\\\"DELETE FROM rate_limits WHERE key LIKE 'login:%'\\\").run();",
      "console.log('cleared');",
      "\"",
    ], { newPage: false }),
    callout("Lupa password total?", [
      "Tanpa password lama DAN tanpa backup secrets.json yang cocok,",
      "file terenkripsi TIDAK BISA dibuka. Tidak ada backdoor. Lihat BAB 6.",
    ], "danger"),

    // --- 3C ---
    bagian("BAGIAN 3C â€” Login OK, file error / terkunci"),
    p("95% kasus: service restart â†’ kunci hilang dari RAM. File TIDAK hilang."),
    num("Logout / clear site data vault"),
    num("Hard refresh Ctrl+Shift+R"),
    num("Login ulang"),
    ...codeBlock([
      "cd /opt/brankas",
      "sudo -u brankas node -e \"",
      "const s=require('./data/secrets.json');",
      "console.log('wrapped', !!s.dataKeyWrapped, 'plain', !!s.dataKey);",
      "\"",
      "# Sehat: wrapped true, plain false",
      "",
      "python3 - <<'PY'",
      "import os",
      "d='/opt/brankas/data/files'",
      "for n in sorted(os.listdir(d))[:3]:",
      "  p=os.path.join(d,n)",
      "  if os.path.isfile(p): print(n, open(p,'rb').read(4))",
      "PY",
      "# Harus: b'VXT1'",
    ]),

    // --- 3Dâ€“3G ---
    bagian("BAGIAN 3D â€” Upload macet"),
    bullet("Satu tab saja; batch 20â€“30 file"),
    bullet("free -h  dan  df -h /"),
    bullet("systemctl restart brankas â†’ login ulang"),
    bullet("VPS ~1 GB RAM / 1 CPU â€” upload massal berat = normal"),

    h2("BAGIAN 3E â€” Gallery error, vault OK", { newPage: true }),
    ...codeBlock([
      "systemctl status foto-gallery --no-pager",
      "systemctl restart foto-gallery",
    ], { newPage: false }),

    h2("BAGIAN 3F â€” Tidak bisa SSH"),
    num("Cek internet laptop"),
    num("Panel provider: Running? IP sama?"),
    num("VNC/Console web dari panel"),
    num("Tunnel biasanya tidak tergantung IP publik statis"),

    h2("BAGIAN 3G â€” Permission denied", { newPage: true }),
    ...codeBlock([
      "chown -R brankas:brankas /opt/brankas/data",
      "chmod 700 /opt/brankas/data",
      "chmod 600 /opt/brankas/data/secrets.json",
      "systemctl restart brankas",
    ], { newPage: false }),

    // ========== BAB 4 ==========
    babStart("4", "Backup & Restore", "Wajib Â· cron Â· restore", [
      "Tanpa secrets.json yang cocok, file VXT1 tidak bisa dibuka. Backup offline rutin.",
    ]),

    figurePage(
      "4.1",
      "Tiga aset WAJIB di-backup",
      "diagram-backup.jpg",
      540,
      304,
      "secrets.json (paling kritis) Â· brankas.db Â· data/files/"
    ),

    bagian("4.1 Yang wajib di-backup"),
    table(
      ["Path", "Kenapa"],
      [
        [{ t: "data/secrets.json", mono: true, bold: true }, "Password hash + kunci enkripsi â€” PALING KRITIS"],
        [{ t: "data/brankas.db (+ WAL)", mono: true }, "Indeks file, trash, session"],
        [{ t: "data/files/", mono: true }, "Dokumen, foto, video (VXT1)"],
        [{ t: "/etc/cloudflared/", mono: true }, "Config + credentials tunnel"],
      ],
      [4000, CONTENT_W - 4000]
    ),
    p("thumbs/ dan staging/ bisa digenerate ulang.", { italics: true }),

    bagian("4.2 Backup otomatis harian (cron 02:00)"),
    ...codeBlock([
      "chmod +x /opt/brankas/deploy/backup.sh",
      "mkdir -p /opt/brankas/backups",
      "crontab -e",
      "# tambah:",
      "0 2 * * * /opt/brankas/deploy/backup.sh >> /var/log/brankas-backup.log 2>&1",
      "",
      "crontab -l",
      "tail -50 /var/log/brankas-backup.log",
      "ls -lah /opt/brankas/backups/",
      "",
      "# Manual sekarang:",
      "/opt/brankas/deploy/backup.sh",
    ]),
    callout("Offsite", [
      "Salin backup ke luar VPS (scp).",
      "Enkripsi secrets.json sebelum upload ke cloud publik.",
    ], "warn"),

    bagian("4.3 Backup manual ke laptop"),
    ...codeBlock([
      "$Vps  = \"vault\"",
      "$Dest = \"C:\\Users\\fahno\\Documents\\vault-backup-$(Get-Date -Format yyyyMMdd)\"",
      "New-Item -ItemType Directory -Path $Dest -Force",
      "scp \"${Vps}:/opt/brankas/data/secrets.json\" \"$Dest\\\"",
      "scp \"${Vps}:/opt/brankas/data/brankas.db*\" \"$Dest\\\"",
      "ssh $Vps \"tar -czf /tmp/vault-files.tgz -C /opt/brankas/data files thumbs\"",
      "scp \"${Vps}:/tmp/vault-files.tgz\" \"$Dest\\\"",
      "ssh $Vps \"tar -czf /tmp/cloudflared-backup.tgz -C /etc cloudflared\"",
      "scp \"${Vps}:/tmp/cloudflared-backup.tgz\" \"$Dest\\\"",
    ]),

    bagian("4.4 Restore dari backup VPS"),
    ...codeBlock([
      "systemctl stop brankas",
      "mv /opt/brankas/data /opt/brankas/data.broken-$(date +%Y%m%d)",
      "mkdir -p /opt/brankas/data",
      "export B=/opt/brankas/backups/YYYYMMDD_HHMMSS",
      "cp -a \"$B/secrets.json\" /opt/brankas/data/",
      "cp -a \"$B/brankas.db\" /opt/brankas/data/",
      "tar -xzf \"$B/files.tar.gz\" -C /opt/brankas/data/",
      "chown -R brankas:brankas /opt/brankas/data",
      "chmod 600 /opt/brankas/data/secrets.json",
      "chmod 700 /opt/brankas/data",
      "systemctl start brankas",
      "curl -sS http://127.0.0.1:3002/api/ping",
    ]),
    callout("Pasangan secrets + files", [
      "secrets.json dan folder files HARUS dari waktu yang sama.",
      "Campur backup A + B = file tidak terbuka.",
    ], "danger"),

    // ========== BAB 5 ==========
    babStart("5", "Cloudflare Tunnel", "cloudflared-inz Â· DNS Â· credentials", [
      "Tunnel = jembatan domain â†’ localhost. Matikan tunnel = vault + gallery offline.",
    ]),
    h2("5.1 Perintah dasar"),
    ...codeBlock([
      "systemctl status cloudflared-inz --no-pager",
      "systemctl restart cloudflared-inz",
      "journalctl -u cloudflared-inz -n 50 --no-pager",
      "cat /etc/cloudflared/config.yml",
      "ls -la /etc/cloudflared/",
    ], { newPage: false }),

    bagian("5.2 Routing normal (config.yml)"),
    ...codeBlock([
      "tunnel: YOUR-TUNNEL-UUID",
      "credentials-file: /etc/cloudflared/YOUR-TUNNEL-UUID.json",
      "",
      "ingress:",
      "  - hostname: vault.vraxtal.site",
      "    service: http://127.0.0.1:3002",
      "  - hostname: gallery.vraxtal.site",
      "    service: http://127.0.0.1:3001",
      "  - service: http_status:404",
    ], { newPage: false }),
    table(
      ["Jangan", "Kenapa"],
      [
        ["Hapus credentials JSON", "Tunnel mati sampai restore"],
        ["Matikan tunnel karena gallery error", "Vault ikut offline"],
        ["Buka port 3001/3002 publik", "Melemahkan keamanan"],
        ["Ubah hostname tanpa DNS", "Domain 404 / 1033"],
      ],
      [4200, CONTENT_W - 4200]
    ),

    bagian("5.3 Backup tunnel ke laptop"),
    ...codeBlock([
      "$Vps = \"vault\"",
      "$Dest = \"C:\\Users\\fahno\\Documents\\cloudflared-backup\"",
      "New-Item -ItemType Directory -Path $Dest -Force",
      "ssh $Vps \"tar -czf /tmp/cf.tgz -C /etc cloudflared\"",
      "scp \"${Vps}:/tmp/cf.tgz\" \"$Dest\\\"",
    ], { newPage: false }),
    p("Salinan juga: INZ Chatbot ARCHIVE\\vps-production\\cloudflared\\"),

    // ========== BAB 6 ==========
    babStart("6", "Enkripsi Â· Password Â· 2FA", "Keamanan vault", [
      "Dua kunci berbeda: password login vs dataKey file. Jangan campur konsepnya.",
    ]),
    h2("6.1 Dua kunci"),
    table(
      ["Nama", "Fungsi", "Di mana"],
      [
        ["Password login", "Masuk UI", "Hash di secrets.json"],
        ["dataKey (file)", "Enkripsi file", "Terbungkus: dataKeyWrapped"],
      ],
      [2800, 3200, CONTENT_W - 6000]
    ),
    table(
      ["Aksi", "Efek"],
      [
        ["Ganti password lewat UI", "dataKey di-bungkus ulang; file tidak di-encrypt ulang"],
        ["Restart / reboot", "dataKey hilang dari RAM â†’ login lagi"],
        ["Hilang secrets.json", "File VXT1 tidak bisa dibuka"],
        ["setup-secrets baru + data lama", "Login baru; file lama tidak cocok"],
      ],
      [4000, CONTENT_W - 4000]
    ),

    bagian("6.2 Ganti password (UI)"),
    num("Login â†’ Sidebar â†’ Change key"),
    num("Password lama + baru â†’ simpan"),
    num("Logout â†’ login password baru"),

    h2("6.3 2FA", { newPage: true }),
    bullet("Aktifkan: Sidebar â†’ Two-factor â†’ scan QR â†’ enable"),
    bullet("Login: password â†’ VRAXTAL AUTHORIZATION â†’ VRAXTAL CODE 6 digit"),
    h3("Darurat: authenticator hilang"),
    ...codeBlock([
      "cp -a /opt/brankas/data/secrets.json /root/secrets.json.bak-$(date +%Y%m%d)",
      "nano /opt/brankas/data/secrets.json",
      "# totpEnabled=false, hapus totpSecret â€” jaga JSON valid",
      "python3 -m json.tool /opt/brankas/data/secrets.json > /dev/null && echo JSON_OK",
      "chown brankas:brankas /opt/brankas/data/secrets.json",
      "chmod 600 /opt/brankas/data/secrets.json",
      "systemctl restart brankas",
    ], { newPage: false }),
    callout("setup-secrets-vps.sh", [
      "HANYA vault kosong, atau restore sepasang secrets+files,",
      "atau SIAP kehilangan akses file lama.",
    ], "danger"),

    bagian("6.4 Catatan teknis singkat"),
    table(
      ["Topik", "Detail"],
      [
        ["Enkripsi at-rest", "AES-256-GCM chunked, magic VXT1"],
        ["Key wrap", "scrypt(password) membuka dataKeyWrapped"],
        ["Session", "SQLite store, cookie brankas.sid"],
        ["Node heap vault", "max-old-space-size=448"],
      ],
      [3000, CONTENT_W - 3000]
    ),

    // ========== BAB 7 ==========
    babStart("7", "Maintenance VPS", "Update Â· RAM Â· disk Â· reboot"),
    h2("7.1 Update sistem (bulanan)"),
    ...codeBlock([
      "apt update && apt upgrade -y",
      "reboot   # jika kernel update",
      "systemctl is-active brankas cloudflared-inz foto-gallery",
      "curl -sS http://127.0.0.1:3002/api/ping",
    ], { newPage: false }),

    bagian("7.2 RAM penuh"),
    ...codeBlock([
      "free -h",
      "ps aux --sort=-%mem | head -15",
      "systemctl restart brankas",
      "systemctl restart foto-gallery",
      "sync; echo 1 > /proc/sys/vm/drop_caches",
    ], { newPage: false }),
    table(
      ["Service", "MemoryHigh", "MemoryMax"],
      [
        ["brankas", "560M", "750M"],
        ["foto-gallery", "~80M", "~112M"],
        ["cloudflared", "â€”", "~128M"],
      ],
      [3400, 3400, CONTENT_W - 6800]
    ),

    bagian("7.3 Disk penuh & port"),
    ...codeBlock([
      "df -h /",
      "du -sh /opt/brankas/data/* /opt/brankas/backups 2>/dev/null",
      "journalctl --vacuum-size=50M",
      "ls -lt /opt/brankas/backups/",
      "",
      "# Port harus localhost saja:",
      "ss -tlnp | grep -E '3001|3002|22'",
    ], { newPage: false }),

    // ========== BAB 8 ==========
    babStart("8", "Kit perintah siap salin", "Kit A sampai G", [
      "Salin-tempel. Setiap kit di halaman sendiri supaya tidak kepotong.",
    ]),

    h2("KIT A â€” Diagnosis 60 detik", { newPage: true }),
    ...codeBlock([
      "systemctl is-active brankas cloudflared-inz foto-gallery",
      "curl -sS http://127.0.0.1:3002/api/ping; echo",
      "free -h | head -2",
      "df -h / | tail -1",
      "journalctl -u brankas -n 20 --no-pager",
      "journalctl -u cloudflared-inz -n 15 --no-pager",
    ], { newPage: false }),

    h2("KIT B â€” Restart stack vault + tunnel", { newPage: true }),
    ...codeBlock([
      "systemctl restart brankas",
      "systemctl restart cloudflared-inz",
      "systemctl is-active brankas cloudflared-inz",
      "curl -sS http://127.0.0.1:3002/api/ping; echo",
      "# LOGIN ULANG di browser",
    ], { newPage: false }),

    h2("KIT C â€” Reboot VPS", { newPage: true }),
    ...codeBlock(["reboot"], { newPage: false }),

    h2("KIT D â€” Perbaiki permission", { newPage: true }),
    ...codeBlock([
      "chown -R brankas:brankas /opt/brankas/data",
      "chmod 700 /opt/brankas/data",
      "chmod 600 /opt/brankas/data/secrets.json",
      "systemctl restart brankas",
    ], { newPage: false }),

    h2("KIT E â€” Health script", { newPage: true }),
    ...codeBlock(["bash /opt/brankas/deploy/check-vps.sh"], { newPage: false }),

    h2("KIT F â€” Backup sekarang", { newPage: true }),
    ...codeBlock([
      "/opt/brankas/deploy/backup.sh",
      "ls -lah /opt/brankas/backups/ | tail -5",
    ], { newPage: false }),

    h2("KIT G â€” Darurat tarik secrets + DB", { newPage: true }),
    ...codeBlock([
      "$Vps = \"vault\"",
      "$Dest = \"C:\\Users\\fahno\\Documents\\vault-emergency-$(Get-Date -Format yyyyMMdd-HHmm)\"",
      "New-Item -ItemType Directory -Path $Dest -Force",
      "scp \"${Vps}:/opt/brankas/data/secrets.json\" \"$Dest\\\"",
      "scp \"${Vps}:/opt/brankas/data/brankas.db\" \"$Dest\\\"",
    ], { newPage: false }),

    // ========== BAB 9 ==========
    babStart("9", "Deploy & update kode", "Dari laptop ke VPS"),
    callout("JANGAN timpa saat deploy", [
      "data/secrets.json Â· data/brankas.db* Â· data/files/ Â· data/thumbs/",
    ], "danger"),
    h2("9.1 Setelah upload kode"),
    ...codeBlock([
      "chown -R brankas:brankas /opt/brankas",
      "chmod 600 /opt/brankas/data/secrets.json",
      "cd /opt/brankas && sudo -u brankas npm install --omit=dev",
      "systemctl restart brankas",
      "curl -sS http://127.0.0.1:3002/api/ping",
    ], { newPage: false }),

    bagian("9.2 Script di laptop"),
    table(
      ["Script", "Fungsi"],
      [
        [{ t: "deploy\\upload-ke-vps.ps1", mono: true }, "Upload file ke VPS"],
        [{ t: "deploy\\deploy-ke-vps.ps1", mono: true }, "Deploy lengkap"],
        [{ t: "deploy\\DEPLOY-VPS.bat", mono: true }, "Shortcut Windows"],
        [{ t: "deploy\\check-vps.sh", mono: true }, "Health check di VPS"],
        [{ t: "deploy\\backup.sh", mono: true }, "Backup harian"],
        [{ t: "deploy\\brankas.service", mono: true }, "Unit systemd vault"],
      ],
      [4200, CONTENT_W - 4200]
    ),
    p("Smoke-test: list file + 1 upload kecil + 1 preview."),

    // ========== BAB 10 ==========
    babStart("10", "Kamus Â· JANGAN Â· Checklist", "Ringkasan operasional"),
    h2("10.1 Error â†’ arti â†’ langkah"),
    table(
      ["Pesan", "Arti", "Langkah"],
      [
        ["502 / 530 / 1033", "Tunnel/origin", "Kit A â†’ Kit B"],
        ["Connection refused :3002", "brankas mati", "restart brankas"],
        ["WRONG CREDENTIALS", "Pass/2FA/limit", "BAB 3B"],
        ["Login OK, preview gagal", "Kunci belum unlock", "Login ulang"],
        ["ENOMEM / killed", "RAM habis", "Restart; batch kecil"],
        ["Disk 100%", "Penuh", "BAB 7.3"],
        ["SSH timeout", "VPS/jaringan", "Panel provider"],
        ["active (failed)", "Crash loop", "journalctl -u NAMA -n 50"],
      ],
      [2800, 2800, CONTENT_W - 5600]
    ),

    bagian("10.2 Daftar JANGAN"),
    table(
      ["#", "Jangan"],
      [
        ["1", "Hapus secrets.json tanpa backup offline"],
        ["2", "Jalankan setup-secrets di vault berisi data"],
        ["3", "Matikan cloudflared-inz coba-coba"],
        ["4", "Buka firewall 3001/3002 ke internet"],
        ["5", "Commit secrets ke GitHub"],
        ["6", "Timpa data/files dari folder laptop kosong"],
        ["7", "Panik hapus file VXT1 (itu normal)"],
        ["8", "Campur secrets backup A + files backup B"],
        ["9", "rm -rf /opt/brankas"],
        ["10", "Force-upgrade Node tanpa uji curl /api/ping"],
      ],
      [800, CONTENT_W - 800]
    ),

    bagian("10.3 Checklist bulanan"),
    bullet("Kit A lulus"),
    bullet("Login vault + buka 1 foto + 1 dokumen"),
    bullet("Ada backup baru di /opt/brankas/backups/"),
    bullet("Salin secrets.json + DB ke laptop/drive aman"),
    bullet("df -h / di bawah 85%"),
    bullet("apt update && apt upgrade jika perlu"),
    bullet("Password di password manager"),
    bullet("2FA authenticator di HP"),
    bullet("Cloudflare tunnel Healthy"),
    bullet("Baca ulang daftar JANGAN"),

    // ========== BAB 11 ==========
    babStart("11", "Lampiran Â· Aset offline", "Laptop Â· VPS Â· archive INZ"),
    h2("11.1 File panduan induk"),
    table(
      ["File", "Lokasi"],
      [
        [{ t: "PDF INDUK", bold: true }, { t: "brankas\\deploy\\VRAXTAL-VAULT-PANDUAN-INDUK.pdf", mono: true }],
        ["Salinan mudah", { t: "Documents\\VRAXTAL-VAULT-PANDUAN-INDUK.pdf", mono: true }],
        ["Word sumber", { t: "brankas\\deploy\\VRAXTAL-VAULT-PANDUAN-INDUK.docx", mono: true }],
        ["Di VPS", { t: "/opt/brankas/deploy/VRAXTAL-VAULT-PANDUAN-INDUK.pdf", mono: true }],
      ],
      [2600, CONTENT_W - 2600]
    ),

    bagian("11.2 Project & archive"),
    table(
      ["Aset", "Lokasi"],
      [
        ["Source vault", { t: "C:\\Users\\fahno\\brankas\\", mono: true }],
        ["Deploy scripts", { t: "C:\\Users\\fahno\\brankas\\deploy\\", mono: true }],
        ["Archive INZ", { t: "C:\\Users\\fahno\\INZ Chatbot ARCHIVE\\", mono: true }],
        ["Redeploy INZ", { t: "INZ Chatbot ARCHIVE\\REDEPLOY.md", mono: true }],
        ["Auth INZ", { t: "INZ Chatbot ARCHIVE\\AUTHORIZATION.md", mono: true }],
        ["Tunnel archive", { t: "INZ Chatbot ARCHIVE\\vps-production\\cloudflared\\", mono: true }],
      ],
      [2600, CONTENT_W - 2600]
    ),

    bagian("11.3 Cheat sheet domain & port"),
    table(
      ["Domain", "Service", "Port"],
      [
        ["vault.vraxtal.site", "brankas", "127.0.0.1:3002"],
        ["gallery.vraxtal.site", "foto-gallery", "127.0.0.1:3001"],
        ["chat.vraxtal.site", "(dihapus; archive)", "â€”"],
      ],
      [3600, 3600, CONTENT_W - 7200]
    ),
    h2("11.4 Pindah VPS / ganti IP"),
    num("Backup penuh vault + /etc/cloudflared (BAB 4 & 5)"),
    num("Install Node, user brankas, salin /opt/brankas"),
    num("Pasang systemd + cloudflared + config"),
    num("DNS CNAME ke tunnel; port hanya 127.0.0.1"),
    num("Kit A + login uji; update IP di cover"),
    spacer(160),
    callout("Selesai â€” PDF Induk v2", [
      "Layout: BAB / BAGIAN / gambar di halaman utuh (tidak kepotong).",
      "Simpan: Documents\\VRAXTAL-VAULT-PANDUAN-INDUK.pdf",
      "Juli 2026.",
    ], "ok"),
    spacer(80),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      children: [
        new TextRun({
          text: "â€” VRAXTAL VAULT Â· Panduan Induk Â· BAB 0â€“11 Â· Layout rapi â€”",
          size: 15,
          italics: true,
          color: "94A3B8",
          font: "Arial",
        }),
      ],
    })
  );

  const doc = new Document({
    styles: {
      default: { document: { run: { font: "Arial", size: 19 } } },
      paragraphStyles: [
        {
          id: "Heading1", name: "Heading 1", basedOn: "Normal", next: "Normal", quickFormat: true,
          run: { size: 26, bold: true, font: "Arial", color: C.navy },
          paragraph: { spacing: { before: 160, after: 120 }, outlineLevel: 0 },
        },
        {
          id: "Heading2", name: "Heading 2", basedOn: "Normal", next: "Normal", quickFormat: true,
          run: { size: 22, bold: true, font: "Arial", color: C.blue },
          paragraph: { spacing: { before: 160, after: 80 }, outlineLevel: 1 },
        },
        {
          id: "Heading3", name: "Heading 3", basedOn: "Normal", next: "Normal", quickFormat: true,
          run: { size: 20, bold: true, font: "Arial", color: C.cyan },
          paragraph: { spacing: { before: 120, after: 60 }, outlineLevel: 2 },
        },
      ],
    },
    numbering: {
      config: [
        {
          reference: "bullets",
          levels: [{
            level: 0, format: LevelFormat.BULLET, text: "â€¢", alignment: AlignmentType.LEFT,
            style: { paragraph: { indent: { left: 720, hanging: 360 } } },
          }],
        },
        {
          reference: "nums",
          levels: [{
            level: 0, format: LevelFormat.DECIMAL, text: "%1.", alignment: AlignmentType.LEFT,
            style: { paragraph: { indent: { left: 720, hanging: 360 } } },
          }],
        },
      ],
    },
    sections: [{
      properties: {
        page: {
          size: { width: A4_W, height: A4_H },
          margin: MARGIN,
        },
      },
      headers: {
        default: new Header({
          children: [
            new Paragraph({
              border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: C.blue, space: 6 } },
              spacing: { after: 40 },
              children: [
                new TextRun({ text: "VRAXTAL VAULT  Â·  PANDUAN INDUK", size: 14, font: "Arial", color: C.navy, bold: true }),
                new TextRun({ text: "   Â·   BAB 0â€“11", size: 12, font: "Arial", color: "94A3B8" }),
              ],
            }),
          ],
        }),
      },
      footers: {
        default: new Footer({
          children: [
            new Paragraph({
              border: { top: { style: BorderStyle.SINGLE, size: 4, color: C.border, space: 8 } },
              alignment: AlignmentType.CENTER,
              spacing: { before: 40 },
              children: [
                new TextRun({ text: "Hal. ", size: 12, font: "Arial", color: "64748B" }),
                new TextRun({ children: [PageNumber.CURRENT], size: 12, font: "Arial", color: "64748B" }),
                new TextRun({ text: "  Â·  vault.vraxtal.site  Â·  Juli 2026 v2", size: 12, font: "Arial", color: "64748B" }),
              ],
            }),
          ],
        }),
      },
      children,
    }],
  });

  const docxPath = path.join(OUT_DIR, `${MASTER}.docx`);
  const buf = await Packer.toBuffer(doc);
  fs.writeFileSync(docxPath, buf);
  console.log("OK_DOCX", docxPath, buf.length);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
