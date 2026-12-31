#!/usr/bin/env python3
"""Build-time static SEO generator for Lightning Network Intelligence (GitHub Actions).

Copies the site into OUT_DIR (never mutating ./data/ or committing generated HTML to Git),
and generates:
  - /stats/index.html        (Live Lightning Network Statistics + aggregate client diversity)
  - /nodes/index.html        (Wave-1 Named Operators & Top Hubs Directory)
  - /nodes/<pubkey>/index.html (~125-150 high-signal named entities + Top-50 PlebRank nodes)
  - Crawlable Top-25 Hubs & Network Pulse static section appended to index.html & prank.html
  - Updated sitemap.xml & static_nodes.json at site root

Policy compliance:
  - Shows inferred client FAMILY (LND, CLN, Eclair, LDK) only when confidence is
    operator/high/medium. Never shows software release versions or CVE/exposure flags.
"""
from __future__ import annotations

import datetime as dt
import html
import json
import os
import re
import shutil
import sys
from pathlib import Path

import duckdb

BASE_URL = "https://lightning.bitcoindatalabs.org"
ORG = {
    "@type": "Organization",
    "@id": "https://bitcoindatalabs.org/#organization",
    "name": "Bitcoin Data Labs",
    "url": "https://bitcoindatalabs.org/",
}

CLIENT_FULL = {
    "LND": "LND (Lightning Network Daemon)",
    "CLN": "Core Lightning (CLN)",
    "LDK": "LDK (Lightning Dev Kit)",
    "Eclair": "Eclair",
}


def clean_client_family(display: str | None, conf: str | None) -> str | None:
    """Return client family name (no version/exposure) only if confidence is operator/high/medium."""
    if not display or not conf:
        return None
    if str(conf).lower() not in ("operator", "high", "medium"):
        return None
    base = str(display).replace(" (likely)", "").strip()
    if base.lower() in ("unknown", ""):
        return None
    return CLIENT_FULL.get(base, base)


def fmt_int(v) -> str:
    try:
        return f"{int(round(float(v))):,}"
    except Exception:
        return "—"


def fmt_btc(sats) -> str:
    try:
        return f"{float(sats) / 1e8:,.2f} BTC"
    except Exception:
        return "—"


def fmt_rank(v) -> str:
    try:
        iv = int(round(float(v)))
        return f"#{iv:,}" if iv > 0 else "—"
    except Exception:
        return "—"


COMMON_CSS = """
  <style>
    :root { --bg:#0b0f17; --card:#131a26; --border:#243044; --text:#e6edf3; --muted:#8ea0b8; --accent:#f7931a; --accent2:#38bdf8; }
    * { box-sizing:border-box; }
    body { margin:0; font-family:Inter,system-ui,-apple-system,sans-serif; background:var(--bg); color:var(--text); line-height:1.6; }
    .wrap { max-width:1040px; margin:0 auto; padding:2rem 1.25rem 4rem; }
    .crumb { font-size:.875rem; color:var(--muted); margin-bottom:1.25rem; }
    .crumb a { color:var(--muted); text-decoration:none; }
    .crumb a:hover { color:var(--accent); }
    h1 { font-size:clamp(1.65rem,3vw,2.35rem); margin:0 0 .5rem; line-height:1.2; }
    h2 { font-size:1.25rem; margin:0 0 .85rem; }
    .lead { color:var(--muted); font-size:1.02rem; margin:0 0 1.4rem; max-width:74ch; }
    .pubkey { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:.82rem; color:var(--muted); word-break:break-all; background:var(--card); border:1px solid var(--border); padding:.45rem .7rem; border-radius:6px; display:inline-block; margin-bottom:1.25rem; }
    .badges { display:flex; flex-wrap:wrap; gap:.5rem; margin-bottom:1.25rem; }
    .badge { font-size:.8rem; font-weight:600; padding:.25rem .65rem; border-radius:999px; background:rgba(247,147,26,.14); color:var(--accent); border:1px solid rgba(247,147,26,.35); }
    .badge.blue { background:rgba(56,189,248,.12); color:var(--accent2); border-color:rgba(56,189,248,.3); }
    .kpi-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(175px,1fr)); gap:.9rem; margin:1.25rem 0 1.75rem; }
    .kpi { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:.95rem 1.1rem; }
    .kpi-label { font-size:.75rem; text-transform:uppercase; letter-spacing:.05em; color:var(--muted); }
    .kpi-val { font-size:1.45rem; font-weight:700; margin-top:.2rem; }
    .kpi-val.accent { color:var(--accent); }
    .kpi-sub { font-size:.8rem; color:var(--muted); margin-top:.15rem; }
    .actions { display:flex; flex-wrap:wrap; gap:.75rem; margin:1.25rem 0 2rem; }
    .btn-primary, .btn-secondary { display:inline-block; padding:.6rem 1.1rem; border-radius:8px; text-decoration:none; font-weight:600; font-size:.9rem; }
    .btn-primary { background:var(--accent); color:#0b0f17; }
    .btn-secondary { background:var(--card); color:var(--text); border:1px solid var(--border); }
    .card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:1.25rem; margin-bottom:1.5rem; overflow-x:auto; }
    table { width:100%; border-collapse:collapse; font-size:.9rem; }
    th, td { text-align:left; padding:.5rem .6rem; border-bottom:1px solid var(--border); }
    th { color:var(--muted); font-weight:600; }
    td a { color:var(--text); text-decoration:none; }
    td a:hover { color:var(--accent); }
    .mono { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:.84rem; }
    .meta-note { font-size:.85rem; color:var(--muted); margin-top:2rem; }
    .meta-note a { color:var(--accent); }
  </style>
"""


def render_node_page(node: dict, peers: list[dict], static_pubkeys: set[str], as_of: str) -> str:
    pk = node["pub_key"]
    alias = (node.get("alias") or pk[:16]).strip()
    entity = (node.get("entity") or "").strip()
    role = (node.get("role") or "").strip()
    client = clean_client_family(node.get("client_display"), node.get("client_confidence"))
    pr = fmt_rank(node.get("pleb_rank"))
    cap_sats = int(round(float(node.get("total_capacity") or 0)))
    cap_btc = fmt_btc(cap_sats)
    ch = fmt_int(node.get("total_channels"))
    med_fee = fmt_int(node.get("med_fee_rate"))
    med_base = fmt_int(node.get("med_base_fee"))
    avg_ch = fmt_btc(node.get("avg_chnl_size") or 0)
    med_ch = fmt_btc(node.get("med_chnl_size") or 0)
    closed = fmt_int(node.get("closed_channels_count") or 0)

    url = f"{BASE_URL}/nodes/{pk}/"
    title = f"{alias} — Lightning Network Node | PlebRank {pr}, {cap_btc} Capacity | Bitcoin Data Labs"
    client_clause = f" Client family: {client}." if client else ""
    entity_clause = f" ({entity})" if entity and entity.lower() != alias.lower() else ""
    desc = (
        f"{alias}{entity_clause} is a public Bitcoin Lightning Network node ranked {pr} by PlebRank "
        f"with {ch} active channels, {cap_btc} ({cap_sats:,} sats) capacity, and {med_fee} ppm median routing fee."
        f"{client_clause} Pubkey: {pk}."
    )

    ld = {
        "@context": "https://schema.org",
        "@graph": [
            {
                "@type": "WebPage",
                "@id": f"{url}#webpage",
                "url": url,
                "name": title,
                "description": desc,
                "dateModified": as_of,
                "isPartOf": {"@type": "WebSite", "name": "Lightning Network Intelligence — Bitcoin Data Labs", "url": f"{BASE_URL}/"},
                "publisher": ORG,
            },
            {
                "@type": "BreadcrumbList",
                "itemListElement": [
                    {"@type": "ListItem", "position": 1, "name": "Bitcoin Data Labs", "item": "https://bitcoindatalabs.org/"},
                    {"@type": "ListItem", "position": 2, "name": "Lightning Intelligence", "item": f"{BASE_URL}/"},
                    {"@type": "ListItem", "position": 3, "name": "Top Nodes", "item": f"{BASE_URL}/nodes/"},
                    {"@type": "ListItem", "position": 4, "name": alias, "item": url},
                ],
            },
            {
                "@type": "Dataset",
                "name": f"{alias} Lightning Network Node Telemetry",
                "description": desc,
                "url": url,
                "license": "https://creativecommons.org/licenses/by/4.0/",
                "creator": ORG,
            },
        ],
    }

    badges = []
    if entity:
        badges.append(f'<span class="badge">{html.escape(entity)}</span>')
    if role:
        badges.append(f'<span class="badge blue">{html.escape(role)}</span>')
    if client:
        badges.append(f'<span class="badge blue">Client: {html.escape(client)}</span>')

    peer_rows = []
    for i, p in enumerate(peers[:15], 1):
        ppk = p["peer_pub"]
        palias = html.escape((p["peer_alias"] or ppk[:16]).strip())
        href = f"../{ppk}/" if ppk in static_pubkeys else f"../../profile.html?node={ppk}"
        peer_rows.append(
            f'          <tr><td>{i}</td><td><a href="{href}">{palias}</a></td>'
            f'<td>{fmt_btc(p["cap"])}</td><td>{fmt_int(p["cnt"])}</td></tr>'
        )
    peers_table = "\n".join(peer_rows) if peer_rows else '<tr><td colspan="4">No public peer channels in latest gossip snapshot.</td></tr>'

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>{html.escape(title)}</title>
  <meta name="description" content="{html.escape(desc)}">
  <link rel="canonical" href="{url}">
  <meta property="og:type" content="website">
  <meta property="og:title" content="{html.escape(title)}">
  <meta property="og:description" content="{html.escape(desc)}">
  <meta property="og:url" content="{url}">
  <meta property="og:image" content="https://bitcoindatalabs.org/screenshots/live/lightning.jpg">
  <meta name="twitter:card" content="summary_large_image">
  <link rel="icon" type="image/png" href="https://bitcoindatalabs.org/favicon.png">
  <script type="application/ld+json">
{json.dumps(ld, indent=2, ensure_ascii=False)}
  </script>
{COMMON_CSS}
</head>
<body>
  <main class="wrap">
    <nav class="crumb" aria-label="Breadcrumb">
      <a href="https://bitcoindatalabs.org/">Bitcoin Data Labs</a> &rsaquo;
      <a href="../../">Lightning Intelligence</a> &rsaquo;
      <a href="../">Top Nodes</a> &rsaquo;
      <span>{html.escape(alias)}</span>
    </nav>

    <h1>{html.escape(alias)} — Lightning Network Node</h1>
    <div class="pubkey">{html.escape(pk)}</div>
    <div class="badges">{"".join(badges)}</div>
    <p class="lead">{html.escape(desc)}</p>

    <div class="kpi-grid">
      <div class="kpi"><div class="kpi-label">PlebRank</div><div class="kpi-val accent">{pr}</div><div class="kpi-sub">Composite centrality score</div></div>
      <div class="kpi"><div class="kpi-label">Total Capacity</div><div class="kpi-val">{cap_btc}</div><div class="kpi-sub">{cap_sats:,} sats</div></div>
      <div class="kpi"><div class="kpi-label">Active Channels</div><div class="kpi-val">{ch}</div><div class="kpi-sub">Median size {med_ch}</div></div>
      <div class="kpi"><div class="kpi-label">Median Routing Fee</div><div class="kpi-val">{med_fee} ppm</div><div class="kpi-sub">Base {med_base} msat</div></div>
    </div>

    <div class="actions">
      <a class="btn-primary" href="../../profile.html?node={html.escape(pk)}">Open Interactive Charts &amp; Full Node Profile</a>
      <a class="btn-secondary" href="../../stats/">Lightning Network Statistics</a>
      <a class="btn-secondary" href="../../prank.html">PlebRank Leaderboard</a>
    </div>

    <section class="card">
      <h2>Graph Centrality &amp; Channel Metrics</h2>
      <table>
        <tbody>
          <tr><th>PlebRank (Composite)</th><td>{pr}</td><th>Capacity Rank</th><td>{fmt_rank(node.get("total_capacity_rank"))}</td></tr>
          <tr><th>Betweenness Centrality Rank</th><td>{fmt_rank(node.get("betweenness_centrality_rank"))}</td><th>Channel Count Rank</th><td>{fmt_rank(node.get("total_channels_rank"))}</td></tr>
          <tr><th>Eigenvector Centrality Rank</th><td>{fmt_rank(node.get("eigenvector_centrality_rank"))}</td><th>Weighted Degree Rank</th><td>{fmt_rank(node.get("capacity_weighted_degree_rank"))}</td></tr>
          <tr><th>Custom PageRank</th><td>{fmt_rank(node.get("custom_pagerank_rank"))}</td><th>Average Channel Size</th><td>{avg_ch}</td></tr>
          <tr><th>Fee Rate Range (ppm)</th><td>{fmt_int(node.get("min_fee_rate"))} &ndash; {fmt_int(node.get("max_fee_rate"))} ppm</td><th>Historical Closed Channels</th><td>{closed}</td></tr>
          <tr><th>Client Family</th><td>{html.escape(client or "Undetermined")}</td><th>Snapshot Date</th><td>{html.escape(as_of)}</td></tr>
        </tbody>
      </table>
    </section>

    <section class="card">
      <h2>Top Connected Lightning Peers (by Channel Capacity)</h2>
      <table>
        <thead><tr><th>#</th><th>Peer Node</th><th>Combined Capacity</th><th>Channels</th></tr></thead>
        <tbody>
{peers_table}
        </tbody>
      </table>
    </section>

    <p class="meta-note">
      Telemetry computed from public Bitcoin Lightning Network gossip &amp; on-chain funding data (CC BY 4.0, Source: Bitcoin Data Labs).
      Read our peer-cited Lightning research on
      <a href="https://bitcoindatalabs.org/deep-dives/analyses/2026-11-client-diversity-explained/">Client Diversity (arXiv:2610.20952)</a>,
      <a href="https://bitcoindatalabs.org/deep-dives/analyses/2026-11-who-patches-lightning/">Upgrade Dynamics (arXiv:2610.30350)</a>, and
      <a href="https://bitcoindatalabs.org/deep-dives/analyses/2026-11-lightning-force-closes/">Force-Close Costs (arXiv:2611.16311)</a>.
    </p>
  </main>
</body>
</html>
"""


def render_stats_page(snap: dict, client_dist: list[tuple[str, int, float]], top_nodes: list[dict], as_of: str) -> str:
    m = snap.get("metrics", {})
    nodes = fmt_int(m.get("active_nodes"))
    channels = fmt_int(m.get("active_channels"))
    cap_btc = f"{float(m.get('total_capacity_btc') or 0):,.2f} BTC"
    med_ch = fmt_int(m.get("median_channel_capacity_sats"))
    opens_7d = fmt_int(m.get("new_channels_7d"))
    closes_7d = fmt_int(m.get("closed_channels_7d"))

    url = f"{BASE_URL}/stats/"
    title = f"Lightning Network Statistics & Analytics ({cap_btc}, {channels} Channels) | Bitcoin Data Labs"
    desc = (
        f"Live open-source Bitcoin Lightning Network statistics as of {as_of}: {cap_btc} total capacity, "
        f"{nodes} active nodes, {channels} public channels, aggregate client implementation share (LND, CLN, LDK, Eclair), and top PlebRank hubs."
    )
    ld = {
        "@context": "https://schema.org",
        "@graph": [
            {"@type": "WebPage", "@id": f"{url}#webpage", "url": url, "name": title, "description": desc, "dateModified": as_of, "publisher": ORG},
            {"@type": "Dataset", "name": "Bitcoin Lightning Network Daily Statistics & Gossip Telemetry", "description": desc, "url": url, "identifier": "https://doi.org/10.5281/zenodo.24292148", "license": "https://creativecommons.org/licenses/by/4.0/", "creator": ORG},
        ],
    }

    total_cl_nodes = sum(c[1] for c in client_dist) or 1
    client_rows = "\n".join(
        f"          <tr><td>{html.escape(c[0])}</td><td>{c[1]:,}</td><td>{c[1]*100.0/total_cl_nodes:.1f}%</td><td>{c[2]:,.2f} BTC</td></tr>"
        for c in client_dist
    )
    top_rows = "\n".join(
        f'          <tr><td>{fmt_rank(n["pleb_rank"])}</td><td><a href="../nodes/{n["pub_key"]}/">{html.escape((n["alias"] or n["pub_key"][:16]).strip())}</a></td>'
        f'<td>{html.escape((n.get("entity") or "—").strip())}</td><td>{fmt_btc(n["total_capacity"])}</td><td>{fmt_int(n["total_channels"])}</td><td>{fmt_int(n["med_fee_rate"])} ppm</td></tr>'
        for n in top_nodes[:25]
    )

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>{html.escape(title)}</title>
  <meta name="description" content="{html.escape(desc)}">
  <link rel="canonical" href="{url}">
  <meta property="og:type" content="website">
  <meta property="og:title" content="{html.escape(title)}">
  <meta property="og:description" content="{html.escape(desc)}">
  <meta property="og:url" content="{url}">
  <meta property="og:image" content="https://bitcoindatalabs.org/screenshots/live/lightning.jpg">
  <meta name="twitter:card" content="summary_large_image">
  <link rel="icon" type="image/png" href="https://bitcoindatalabs.org/favicon.png">
  <script type="application/ld+json">
{json.dumps(ld, indent=2, ensure_ascii=False)}
  </script>
{COMMON_CSS}
</head>
<body>
  <main class="wrap">
    <nav class="crumb" aria-label="Breadcrumb">
      <a href="https://bitcoindatalabs.org/">Bitcoin Data Labs</a> &rsaquo;
      <a href="../">Lightning Intelligence</a> &rsaquo;
      <span>Network Statistics</span>
    </nav>

    <h1>Bitcoin Lightning Network Statistics &amp; Analytics</h1>
    <p class="lead">{html.escape(desc)}</p>

    <div class="kpi-grid">
      <div class="kpi"><div class="kpi-label">Public Network Capacity</div><div class="kpi-val accent">{cap_btc}</div><div class="kpi-sub">As of {html.escape(as_of)}</div></div>
      <div class="kpi"><div class="kpi-label">Active Public Nodes</div><div class="kpi-val">{nodes}</div><div class="kpi-sub">7d net: {fmt_int(m.get("delta_nodes_7d"))}</div></div>
      <div class="kpi"><div class="kpi-label">Public Channels</div><div class="kpi-val">{channels}</div><div class="kpi-sub">Median {med_ch} sats</div></div>
      <div class="kpi"><div class="kpi-label">7-Day Channel Churn</div><div class="kpi-val">{opens_7d} / {closes_7d}</div><div class="kpi-sub">Opens / Closes</div></div>
    </div>

    <div class="actions">
      <a class="btn-primary" href="../">Open Interactive Lightning Explorer</a>
      <a class="btn-secondary" href="../nodes/">Browse Top Operators &amp; Hubs</a>
      <a class="btn-secondary" href="../reports.html">Weekly &amp; Monthly On-Chain Reports</a>
    </div>

    <section class="card">
      <h2>Aggregate Lightning Client Implementation Share (Gossip-Inferred)</h2>
      <p style="color:var(--muted);font-size:.9rem;margin-top:0;">Aggregate network breakdown across public nodes in the latest gossip snapshot (no software versions or vulnerability exposures attributed to individual nodes).</p>
      <table>
        <thead><tr><th>Client Family</th><th>Public Nodes</th><th>Node Share</th><th>Gross Capacity Sum</th></tr></thead>
        <tbody>
{client_rows}
        </tbody>
      </table>
    </section>

    <section class="card">
      <h2>Top 25 Lightning Network Nodes (by PlebRank)</h2>
      <table>
        <thead><tr><th>PlebRank</th><th>Node Alias</th><th>Operator / Entity</th><th>Capacity</th><th>Channels</th><th>Med. Fee</th></tr></thead>
        <tbody>
{top_rows}
        </tbody>
      </table>
    </section>

    <section class="card">
      <h2>Empirical Lightning Network Research Benchmarks (Bitcoin Data Labs)</h2>
      <ul>
        <li><strong>Client Diversity (<a href="https://bitcoindatalabs.org/deep-dives/analyses/2026-11-client-diversity-explained/" style="color:var(--accent);">arXiv:2610.20952</a>):</strong> Systemic impact depends on whether an outage reaches routing hubs, not raw node share.</li>
        <li><strong>Security Patch Lag (<a href="https://bitcoindatalabs.org/deep-dives/analyses/2026-11-who-patches-lightning/" style="color:var(--accent);">arXiv:2610.30350</a>):</strong> Operators upgrade on platform release cadences rather than security advisory dates.</li>
        <li><strong>Force-Close Costs (<a href="https://bitcoindatalabs.org/deep-dives/analyses/2026-11-lightning-force-closes/" style="color:var(--accent);">arXiv:2611.16311</a>):</strong> Across 973,581 channel closes (2018&ndash;2026), force closes cost 2&ndash;6&times; cooperative closes and do not surge in waves during fee spikes.</li>
      </ul>
    </section>

    <p class="meta-note">
      Open archival dataset: <a href="https://doi.org/10.5281/zenodo.24292148">Zenodo DOI 10.5281/zenodo.24292148</a> &middot;
      <a href="https://huggingface.co/datasets/BitcoindataLabs/ln-gossip-daily">Hugging Face ln-gossip-daily</a> &middot;
      <a href="https://github.com/bitcoindatalabs/lightning-data">GitHub lightning-data</a>.
    </p>
  </main>
</body>
</html>
"""


def render_directory_page(nodes: list[dict], as_of: str) -> str:
    url = f"{BASE_URL}/nodes/"
    title = f"Top {len(nodes)} Bitcoin Lightning Network Nodes & Operators — PlebRank Directory | Bitcoin Data Labs"
    desc = f"Directory of {len(nodes)} major Bitcoin Lightning Network operators, LSPs, exchanges, wallets, and top PlebRank routing hubs with live capacity, channel counts, and fee metrics (as of {as_of})."
    rows = "\n".join(
        f'          <tr><td>{fmt_rank(n["pleb_rank"])}</td><td><a href="{n["pub_key"]}/">{html.escape((n["alias"] or n["pub_key"][:16]).strip())}</a></td>'
        f'<td>{html.escape((n.get("entity") or "—").strip())}</td><td>{html.escape((clean_client_family(n.get("client_display"), n.get("client_confidence")) or "—").split(" ")[0])}</td>'
        f'<td>{fmt_btc(n["total_capacity"])}</td><td>{fmt_int(n["total_channels"])}</td><td>{fmt_int(n["med_fee_rate"])} ppm</td></tr>'
        for n in nodes
    )
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>{html.escape(title)}</title>
  <meta name="description" content="{html.escape(desc)}">
  <link rel="canonical" href="{url}">
  <link rel="icon" type="image/png" href="https://bitcoindatalabs.org/favicon.png">
{COMMON_CSS}
</head>
<body>
  <main class="wrap">
    <nav class="crumb" aria-label="Breadcrumb">
      <a href="https://bitcoindatalabs.org/">Bitcoin Data Labs</a> &rsaquo;
      <a href="../">Lightning Intelligence</a> &rsaquo;
      <span>Top Nodes &amp; Operators</span>
    </nav>
    <h1>Top Bitcoin Lightning Network Nodes &amp; Operators</h1>
    <p class="lead">{html.escape(desc)}</p>
    <div class="actions">
      <a class="btn-primary" href="../">Search All 10,000+ Nodes</a>
      <a class="btn-secondary" href="../stats/">Live Network Statistics</a>
      <a class="btn-secondary" href="../prank.html">Full PlebRank Leaderboard</a>
    </div>
    <section class="card">
      <table>
        <thead><tr><th>PlebRank</th><th>Node Alias</th><th>Operator / Entity</th><th>Client</th><th>Capacity</th><th>Channels</th><th>Med. Fee</th></tr></thead>
        <tbody>
{rows}
        </tbody>
      </table>
    </section>
  </main>
</body>
</html>
"""


def main() -> int:
    repo_root = Path(__file__).resolve().parents[1]
    out_dir = Path(sys.argv[1]) if len(sys.argv) > 1 else repo_root / "_site"

    if out_dir.exists():
        shutil.rmtree(out_dir)

    ignore = shutil.ignore_patterns(".git", ".github", "_site", ".DS_Store", "*.pyc", "__pycache__")
    shutil.copytree(repo_root, out_dir, ignore=ignore)

    import os, tempfile, urllib.request
    data_base = os.environ.get("LN_DATA_BASE", "https://bitcoindatalabs.org/lightning-data/data/").rstrip("/") + "/"
    local_override = os.environ.get("LN_DATA_LOCAL_DIR")
    tmp_ctx = tempfile.TemporaryDirectory(prefix="bdl_ln_seo_")
    tmp_dir = Path(tmp_ctx.name)

    def resolve_asset(rel: str) -> Path:
        if local_override:
            cand = Path(local_override) / rel
            if cand.is_file():
                return cand
        local_repo = repo_root / "data" / rel
        if local_repo.is_file():
            return local_repo
        dest = tmp_dir / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        req = urllib.request.Request(data_base + rel, headers={"User-Agent": "bitcoindatalabs-seo-builder/1.0"})
        with urllib.request.urlopen(req, timeout=60) as resp:
            dest.write_bytes(resp.read())
        return dest

    con = duckdb.connect()
    np_pq = str(resolve_asset("node_profile.parquet"))
    ch_pq = str(resolve_asset("channel_profile.parquet"))
    snap = json.loads(resolve_asset("daily_snapshot.json").read_text(encoding="utf-8"))
    as_of = str(snap.get("as_of") or dt.date.today().isoformat())

    # Wave 1 quality-gated nodes: named operators (ch>=3) UNION top 50 PlebRank nodes
    q_nodes = """
        SELECT * FROM read_parquet(?)
        WHERE in_latest_gossip = true
          AND total_channels >= 3
          AND (
            (entity IS NOT NULL AND length(trim(entity)) > 0)
            OR (pleb_rank IS NOT NULL AND pleb_rank <= 50)
          )
        ORDER BY COALESCE(pleb_rank, 999999) ASC, total_capacity DESC
    """
    cur = con.execute(q_nodes, [np_pq])
    cols = [d[0] for d in cur.description]
    selected_nodes = [dict(zip(cols, r)) for r in cur.fetchall()]
    static_pubkeys = {n["pub_key"] for n in selected_nodes}

    # Precompute top peers per selected node in one DuckDB query
    pk_list_sql = ",".join("'" + pk.replace("'", "") + "'" for pk in static_pubkeys)
    q_peers = f"""
        WITH edges AS (
            SELECT node1_pub AS src, node2_pub AS peer_pub, alias_2 AS peer_alias, capacity
            FROM read_parquet(?) WHERE in_latest_gossip = true AND node1_pub IN ({pk_list_sql})
            UNION ALL
            SELECT node2_pub AS src, node1_pub AS peer_pub, alias_1 AS peer_alias, capacity
            FROM read_parquet(?) WHERE in_latest_gossip = true AND node2_pub IN ({pk_list_sql})
        )
        SELECT src, peer_pub, ANY_VALUE(peer_alias) AS peer_alias, SUM(capacity) AS cap, COUNT(*) AS cnt
        FROM edges
        GROUP BY src, peer_pub
        ORDER BY src, cap DESC
    """
    peers_by_src: dict[str, list[dict]] = {}
    for src, peer_pub, peer_alias, cap, cnt in con.execute(q_peers, [ch_pq, ch_pq]).fetchall():
        lst = peers_by_src.setdefault(src, [])
        if len(lst) < 15:
            lst.append({"peer_pub": peer_pub, "peer_alias": peer_alias, "cap": cap, "cnt": cnt})

    # Aggregate client family breakdown (all active public nodes)
    q_clients = """
        SELECT
            CASE
                WHEN client_display LIKE 'LND%' THEN 'LND (Lightning Network Daemon)'
                WHEN client_display LIKE 'CLN%' THEN 'Core Lightning (CLN)'
                WHEN client_display LIKE 'LDK%' THEN 'LDK (Lightning Dev Kit)'
                WHEN client_display LIKE 'Eclair%' THEN 'Eclair'
                ELSE 'Other / Undetermined'
            END AS fam,
            COUNT(*) AS n,
            SUM(COALESCE(total_capacity, 0)) / 1e8 AS cap_btc
        FROM read_parquet(?)
        WHERE in_latest_gossip = true
        GROUP BY 1
        ORDER BY 2 DESC
    """
    client_dist = con.execute(q_clients, [np_pq]).fetchall()

    # Write /stats/index.html
    stats_dir = out_dir / "stats"
    stats_dir.mkdir(parents=True, exist_ok=True)
    (stats_dir / "index.html").write_text(render_stats_page(snap, client_dist, selected_nodes, as_of), encoding="utf-8")

    # Write /nodes/index.html and /nodes/<pubkey>/index.html
    nodes_dir = out_dir / "nodes"
    nodes_dir.mkdir(parents=True, exist_ok=True)
    (nodes_dir / "index.html").write_text(render_directory_page(selected_nodes, as_of), encoding="utf-8")
    for n in selected_nodes:
        nd = nodes_dir / n["pub_key"]
        nd.mkdir(parents=True, exist_ok=True)
        (nd / "index.html").write_text(
            render_node_page(n, peers_by_src.get(n["pub_key"], []), static_pubkeys, as_of),
            encoding="utf-8",
        )

    # Inject clean static crawlable Top-20 Hubs & Stats summary at bottom of index.html & prank.html
    top20_links = "\n".join(
        f'          <tr><td>{fmt_rank(n["pleb_rank"])}</td><td><a href="nodes/{n["pub_key"]}/">{html.escape((n["alias"] or n["pub_key"][:16]).strip())}</a></td>'
        f'<td>{html.escape((n.get("entity") or "—").strip())}</td><td>{fmt_btc(n["total_capacity"])}</td><td>{fmt_int(n["total_channels"])}</td></tr>'
        for n in selected_nodes[:20]
    )
    m = snap.get("metrics", {})
    crawl_section = f"""
    <section id="lightning-seo-directory" aria-label="Lightning Network Snapshot and Top Nodes" style="max-width:1200px;margin:2rem auto;padding:1.5rem;border-top:1px solid rgba(128,128,128,0.2);">
      <h2 style="font-size:1.25rem;margin:0 0 .5rem;">Lightning Network Snapshot &amp; Top PlebRank Nodes ({html.escape(as_of)})</h2>
      <p style="opacity:.82;font-size:.92rem;margin:0 0 1rem;">
        Public capacity: <strong>{float(m.get('total_capacity_btc') or 0):,.2f} BTC</strong> &middot;
        Active nodes: <strong>{fmt_int(m.get('active_nodes'))}</strong> &middot;
        Channels: <strong>{fmt_int(m.get('active_channels'))}</strong>.
        Explore <a href="stats/">full Lightning Network statistics</a> or browse all <a href="nodes/">{len(selected_nodes)} named operators &amp; routing hubs</a>.
      </p>
      <div style="overflow-x:auto;">
        <table style="width:100%;border-collapse:collapse;font-size:.88rem;">
          <thead><tr style="text-align:left;border-bottom:1px solid rgba(128,128,128,0.25);"><th style="padding:.4rem;">PlebRank</th><th style="padding:.4rem;">Node</th><th style="padding:.4rem;">Entity</th><th style="padding:.4rem;">Capacity</th><th style="padding:.4rem;">Channels</th></tr></thead>
          <tbody>
{top20_links}
          </tbody>
        </table>
      </div>
    </section>
"""
    for fname in ("index.html", "prank.html"):
        hp = out_dir / fname
        if hp.exists():
            htxt = hp.read_text(encoding="utf-8")
            if "lightning-seo-directory" not in htxt:
                htxt = re.sub(r"(</body>)", lambda mm: crawl_section + mm.group(1), htxt, count=1, flags=re.I)
                hp.write_text(htxt, encoding="utf-8")

    # Emit static sitemap.xml covering core pages + /stats/ + /nodes/ + all Wave-1 node pages
    sm_urls = [
        f"{BASE_URL}/",
        f"{BASE_URL}/stats/",
        f"{BASE_URL}/nodes/",
        f"{BASE_URL}/prank.html",
        f"{BASE_URL}/explorer.html",
        f"{BASE_URL}/channel-explorer.html",
        f"{BASE_URL}/node-comparison.html",
        f"{BASE_URL}/reports.html",
    ] + [f"{BASE_URL}/nodes/{n['pub_key']}/" for n in selected_nodes]

    sm = (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n'
        + "\n".join(f"  <url><loc>{u}</loc><lastmod>{as_of}</lastmod></url>" for u in sm_urls)
        + "\n</urlset>\n"
    )
    (out_dir / "sitemap.xml").write_text(sm, encoding="utf-8")
    (out_dir / "static_nodes.json").write_text(json.dumps(sorted(static_pubkeys)), encoding="utf-8")
    print(f"Built Lightning SEO site into {out_dir}: /stats/ + /nodes/ + {len(selected_nodes)} node pages ({len(sm_urls)} sitemap URLs, as_of={as_of})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
