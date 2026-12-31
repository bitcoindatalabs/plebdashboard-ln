import { lnDataUrl, LN_DATA_BASE } from './data-url.js?v=1';

function escapeHtml(val) {
    return String(val ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

const HYPARQUET_URL = 'https://cdn.jsdelivr.net/npm/hyparquet@1.17.1/+esm';
const PROFILE_URL = 'https://lightning.bitcoindatalabs.org/profile.html';

// Columns the lookup needs; the other 45 are only decoded for a full profile.
const LOOKUP_COLUMNS = ['pub_key', 'alias', 'entity', 'pleb_rank', 'total_channels', 'total_capacity',
    'in_latest_gossip', 'update_dt'];

// Quick-jump chips: operator (entity column) -> its best-ranked node in the latest gossip. No pubkey is hard-coded,
// and an operator whose node has gone quiet drops out until it is back.
const FEATURED_OPERATORS = [
    { label: 'ACINQ', entity: 'acinq' },
    { label: 'Bitfinex', entity: 'bitfinex' },
    { label: 'Kraken', entity: 'kraken' },
    { label: 'LNBiG', entity: 'lnbig' },
    { label: 'Strike', entity: 'strike' },
    { label: 'Block', entity: 'block / spiral' },
    { label: 'River', entity: 'river financial' },
    { label: 'Wallet of Satoshi', entity: 'wallet of satoshi' }
];
const MAX_SUGGESTIONS = 8;
const MAX_CLOSEST = 6;

// The six rank measures on the node page (radar and list, same order). Ranks come from ln_bdl_tables_upsert.py.
const RANK_MEASURES = [
    { key: 'pleb_rank', short: 'Overall', name: 'Overall (PlebRank)', icon: 'fa-trophy',
      desc: 'Combined score of the five measures below plus PageRank' },
    { key: 'total_capacity_rank', short: 'Capacity', name: 'Capacity', icon: 'fa-coins',
      desc: 'Bitcoin locked in public channels' },
    { key: 'total_channels_rank', short: 'Channels', name: 'Channels', icon: 'fa-network-wired',
      desc: 'Number of public channels' },
    { key: 'betweenness_centrality_rank', short: 'Betweenness', name: 'Betweenness', icon: 'fa-project-diagram',
      desc: 'How often the node lies on shortest paths between other nodes' },
    { key: 'capacity_weighted_degree_rank', short: 'Weighted degree', name: 'Weighted degree', icon: 'fa-share-alt',
      desc: 'Connections weighted by channel size' },
    { key: 'eigenvector_centrality_rank', short: 'Eigenvector', name: 'Eigenvector', icon: 'fa-star',
      desc: 'Connected to nodes that are themselves well connected' }
];

// Trims input and reduces a pasted connect string (pubkey@host:port) to its pubkey.
function cleanNodeQuery(raw) {
    const q = String(raw || '').trim();
    const connect = q.match(/^(0[23][0-9a-f]{64})@/i);
    return connect ? connect[1] : q;
}

const isFullPubkey = q => /^0[23][0-9a-f]{64}$/i.test(q);
const profileHref = pubkey => `profile.html?node=${encodeURIComponent(pubkey)}`;
const rankOf = node => Number(node.pleb_rank) || Infinity;
const byRank = (a, b) => (rankOf(a) < rankOf(b) ? -1 : rankOf(a) > rankOf(b) ? 1 : 0);

// Pubkey first, then alias. Aliases are not unique: the best-ranked node wins.
function findNode(rows, query) {
    const q = query.toLowerCase();
    return rows.find(n => n.pub_key === q)
        || rows.filter(n => n.alias && n.alias.toLowerCase() === q).sort(byRank)[0]
        || null;
}

// Search box, suggestions and chips of the lookup section. Works before the index has loaded.
class NodeLookup {
    constructor(formatCapacity) {
        this.formatCapacity = formatCapacity;
        this.index = null;          // null until setRows()
        this.results = [];
        this.active = -1;
        this.submitWhenReady = false;
        this.form = document.getElementById('lookupForm');
        this.input = document.getElementById('lookupInput');
        this.list = document.getElementById('lookupSuggestions');
        this.status = document.getElementById('lookupStatus');
        this.bindEvents();
    }

    static squash(text) {
        return text.replace(/[\s\-_.]/g, '');
    }

    setRows(rows) {
        this.index = rows.filter(n => n.pub_key).sort(byRank).map(node => {
            const alias = (node.alias || '').toLowerCase();
            const entity = (node.entity || '').toLowerCase();
            return { node, alias, entity, aliasKey: NodeLookup.squash(alias), entityKey: NodeLookup.squash(entity) };
        });
        if (this.submitWhenReady) {
            this.submit();
        } else if (document.activeElement === this.input) {
            this.update();
        }
    }

    // Lower is better; -1 is no match. Ties keep PlebRank order because the index is sorted by it.
    static score(entry, q, key) {
        const { node, alias, entity, aliasKey, entityKey } = entry;
        if (node.pub_key === q) return 0;
        if (alias === q) return 1;
        if (entity === q || (key && (aliasKey === key || entityKey === key))) return 2;
        if (alias.startsWith(q)) return 3;
        if (entity.startsWith(q) || (key && aliasKey.startsWith(key))) return 4;
        if (q.length >= 4 && node.pub_key.startsWith(q)) return 4;
        if (alias.includes(q) || entity.includes(q)) return 5;
        if (key.length >= 3 && (aliasKey.includes(key) || entityKey.includes(key))) return 5;
        return -1;
    }

    search(raw, limit = MAX_SUGGESTIONS) {
        const q = cleanNodeQuery(raw).toLowerCase();
        if (!q || !this.index) return [];
        const key = NodeLookup.squash(q);
        return this.index
            .map(entry => ({ node: entry.node, score: NodeLookup.score(entry, q, key) }))
            .filter(hit => hit.score >= 0)
            .sort((a, b) => a.score - b.score)
            .slice(0, limit)
            .map(hit => hit.node);
    }

    bindEvents() {
        this.input.addEventListener('input', () => {
            this.submitWhenReady = false;
            this.update();
        });
        this.input.addEventListener('focus', () => this.update());
        this.input.addEventListener('keydown', e => this.onKeydown(e));

        this.form.addEventListener('submit', e => {
            e.preventDefault();
            this.submit();
        });
        this.form.addEventListener('focusout', e => {
            if (!this.form.contains(e.relatedTarget)) this.close();
        });

        // Keep focus in the input while a suggestion is being clicked, so focusout doesn't close the list first
        this.list.addEventListener('mousedown', e => e.preventDefault());
        this.list.addEventListener('mousemove', e => {
            const row = e.target.closest('.suggestion-item');
            if (row) this.setActive([...this.list.children].indexOf(row), false);
        });

        document.addEventListener('keydown', e => {
            if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
            if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '')) return;
            e.preventDefault();
            this.input.focus();
            this.input.select();
        });
    }

    onKeydown(e) {
        if (e.isComposing) return;
        if (e.key === 'Escape') {
            this.submitWhenReady = false;
            this.close();
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            if (!this.results.length) {
                this.update();
                return;
            }
            const step = e.key === 'ArrowDown' ? 1 : -1;
            this.setActive((this.active + step + this.results.length) % this.results.length);
        }
    }

    // Enter / arrow button: open the highlighted node. The first match is always highlighted, so this is never a surprise.
    submit() {
        const query = cleanNodeQuery(this.input.value);
        if (!query) {
            this.input.focus();
            return;
        }
        if (!this.index) {
            this.submitWhenReady = true;
            this.update();
            return;
        }
        this.submitWhenReady = false;
        if (!this.results.length) this.update();
        const node = this.results[this.active];
        if (node) window.location.href = profileHref(node.pub_key);
    }

    update() {
        const query = cleanNodeQuery(this.input.value);
        if (!query) {
            this.close();
            return;
        }
        if (!this.index) {
            this.showNote(this.submitWhenReady ? 'Loading node index… opening the best match next' : 'Loading node index…', true);
            return;
        }
        this.results = this.search(query);
        if (!this.results.length) {
            this.showNote(isFullPubkey(query)
                ? 'This public key is not in the current snapshot'
                : 'No matching node. Try a shorter alias or the start of a pubkey');
            return;
        }
        this.list.replaceChildren(...this.results.map((node, i) => this.renderRow(node, i, query)));
        this.open();
        this.setActive(0);
        const n = this.results.length;
        this.status.textContent = `${n}${n === MAX_SUGGESTIONS ? ' or more' : ''} matching node${n === 1 ? '' : 's'}`;
    }

    // Aliases come from public gossip, i.e. anyone can set them: text nodes only, never innerHTML.
    renderRow(node, i, query) {
        const el = (tag, className, ...children) => {
            const e = document.createElement(tag);
            e.className = className;
            e.append(...children);
            return e;
        };
        const alias = node.alias || node.pub_key.slice(0, 20);
        const shortKey = `${node.pub_key.slice(0, 8)}…${node.pub_key.slice(-6)}`;

        const title = el('span', 'suggestion-main', el('span', 'suggestion-alias', ...this.highlight(alias, query)));
        if (node.pleb_rank) title.append(el('span', 'suggestion-rank', `#${Number(node.pleb_rank).toLocaleString()}`));

        const meta = el('span', 'np-suggestion-meta');
        if (node.entity && node.entity.toLowerCase() !== alias.toLowerCase()) {
            meta.append(el('span', 'np-suggestion-entity', ...this.highlight(node.entity, query)));
        }
        meta.append(el('span', 'suggestion-pubkey', shortKey));
        if (node.in_latest_gossip === false) meta.append(el('span', 'np-suggestion-stale', 'Not in latest gossip'));

        const channels = Number(node.total_channels) || 0;
        const row = el('a', 'suggestion-item',
            el('span', 'np-suggestion-id', title, meta),
            el('span', 'np-suggestion-stats',
                el('strong', '', this.formatCapacity(node.total_capacity)),
                el('span', '', `${channels.toLocaleString()} channel${channels === 1 ? '' : 's'}`)));
        row.href = profileHref(node.pub_key);
        row.id = `lookupOption${i}`;
        row.tabIndex = -1;
        row.setAttribute('role', 'option');
        return row;
    }

    highlight(text, query) {
        const lower = text.toLowerCase();
        const at = lower.length === text.length ? lower.indexOf(query.toLowerCase()) : -1;
        if (at < 0) return [text];
        const mark = document.createElement('mark');
        mark.textContent = text.slice(at, at + query.length);
        return [text.slice(0, at), mark, text.slice(at + query.length)];
    }

    setActive(i, scroll = true) {
        this.active = i;
        [...this.list.children].forEach((row, n) => {
            row.classList.toggle('highlighted', n === i);
            row.setAttribute('aria-selected', String(n === i));
        });
        const row = this.list.children[i];
        if (!row) return;
        this.input.setAttribute('aria-activedescendant', row.id);
        if (scroll) row.scrollIntoView({ block: 'nearest' });
    }

    showNote(text, busy = false) {
        this.results = [];
        this.active = -1;
        const note = document.createElement('div');
        note.className = 'np-suggestion-note';
        note.setAttribute('role', 'presentation');
        if (busy) {
            const icon = document.createElement('i');
            icon.className = 'fas fa-spinner fa-spin';
            note.append(icon, ' ');
        }
        note.append(text);
        this.list.replaceChildren(note);
        this.input.removeAttribute('aria-activedescendant');
        this.status.textContent = text;
        this.open();
    }

    open() {
        this.list.style.display = 'block';
        this.input.setAttribute('aria-expanded', 'true');
    }

    close() {
        this.list.style.display = 'none';
        this.list.replaceChildren();
        this.results = [];
        this.active = -1;
        this.status.textContent = '';
        this.input.setAttribute('aria-expanded', 'false');
        this.input.removeAttribute('aria-activedescendant');
    }

    // Chips under the box: closest matches to a failed query if there are any, otherwise well-known operators.
    // Returns whether closest matches were found.
    renderChips(failedQuery) {
        const closest = failedQuery ? this.search(failedQuery, MAX_CLOSEST) : [];
        const chips = closest.length
            ? closest.map(node => ({ node, label: node.alias || node.pub_key.slice(0, 12) }))
            : this.featuredChips();

        const label = document.createElement('span');
        label.className = 'quick-tags-label';
        const icon = document.createElement('i');
        icon.className = 'fas fa-bolt';
        icon.setAttribute('aria-hidden', 'true');
        label.append(icon, closest.length ? ' Closest matches:' : ' Popular:');

        document.getElementById('lookupChips').replaceChildren(label, ...chips.map(({ node, label: text }) => {
            const a = document.createElement('a');
            a.className = 'quick-tag-chip';
            a.href = profileHref(node.pub_key);
            a.textContent = text;
            a.title = `${node.alias || node.pub_key} · PlebRank #${Number(node.pleb_rank).toLocaleString()}`;
            return a;
        }));
        return closest.length > 0;
    }

    featuredChips() {
        const chips = FEATURED_OPERATORS
            .map(op => ({ label: op.label, node: this.index.find(e => e.entity === op.entity && e.node.in_latest_gossip !== false)?.node }))
            .filter(chip => chip.node);
        // Operators can be renamed or leave the data: top up with the best-ranked nodes
        for (const { node } of this.index) {
            if (chips.length >= 6) break;
            if (node.alias && !chips.some(c => c.node === node)) chips.push({ label: node.alias, node });
        }
        return chips;
    }

    renderCount() {
        const latest = this.index.reduce((max, e) => (e.node.update_dt > max ? e.node.update_dt : max), '');
        let text = `${this.index.length.toLocaleString()} public nodes`;
        if (/^\d{8}$/.test(latest)) {
            const d = new Date(Date.UTC(+latest.slice(0, 4), +latest.slice(4, 6) - 1, +latest.slice(6)));
            text += `, updated ${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}`;
        }
        document.getElementById('lookupCount').textContent = text;
    }
}

class NodeProfileManager {
    constructor() {
        this.nodeData = null;
        this.nodeId = this.getNodeIdFromUrl();
        this.chartManager = null;
        this.channelsTableManager = null;
        this.connectAddress = null;
        this.nodeTypes = [];
        this.channelsTableLoaded = false;
        this.channelsTreemapLoaded = false;
        this.init();
    }

    getNodeIdFromUrl() {
        const urlParams = new URLSearchParams(window.location.search);
        return cleanNodeQuery(urlParams.get('node'));
    }

    async init() {
        if (!this.nodeId) {
            await this.initLookup();
            return;
        }

        await this.loadNodeData();
        this.setupEventListeners();
        this.setupChannelSwitcher();
    }

    // /profile.html without ?node=: an indexable lookup page, usable while the node index loads
    async initLookup() {
        document.title = 'Lightning Node Lookup – Search by Alias or Pubkey | Bitcoin Data Labs';
        this.setCanonical(PROFILE_URL);
        this.showLookup();
        const lookup = this.createLookup();
        // On touch devices autofocus would open the keyboard over the chips
        if (window.matchMedia('(hover: hover) and (pointer: fine)').matches) lookup.input.focus();

        try {
            const rows = await this.loadNodeRows(LOOKUP_COLUMNS);
            lookup.setRows(rows);
            lookup.renderChips();
            lookup.renderCount();
        } catch (error) {
            console.error('Error loading node index:', error);
            this.showLoadFailure();
        }
    }

    createLookup() {
        return new NodeLookup(capacity => this.formatCapacity(capacity));
    }

    async loadNodeData() {
        try {
            const [rows] = await Promise.all([this.loadNodeRows(), this.loadNodeTypes()]);
            this.rankTotal = rows.reduce((mx, n) => Math.max(mx, Number(n.pleb_rank) || 0), 0) || 10000;
            this.nodeData = findNode(rows, this.nodeId);

            if (!this.nodeData) {
                this.showNotFound(rows);
                return;
            }

            // Override node_type from ln_node_types.json if available
            const typeEntry = this.nodeTypes.find(t => t.pub_key === this.nodeData.pub_key);
            if (typeEntry) {
                this.nodeData.node_type = typeEntry.node_type;
                if (typeEntry.entity) this.nodeData.entity = typeEntry.entity;
                if (typeEntry.role) this.nodeData.role = typeEntry.role;
            }
            this.populateProfile();
            this.showProfile();
        } catch (error) {
            console.error('Error loading node data:', error);
            this.showLoadFailure();
        }
    }

    async loadNodeTypes() {
        try {
            const response = await fetch(lnDataUrl('data/ln_node_types.json'));
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            this.nodeTypes = await response.json();
        } catch (error) {
            console.warn('Failed to load node types:', error);
            this.nodeTypes = [];
        }
    }

    // Rows of node_profile.parquet (all columns unless given). Throws if the reader, the file or the decode fails.
    async loadNodeRows(columns) {
        const [{ parquetRead }, file] = await Promise.all([
            import(HYPARQUET_URL),
            fetch(lnDataUrl('data/node_profile.parquet')).then(response => {
                if (!response.ok) throw new Error(`HTTP ${response.status}`);
                return response.arrayBuffer();
            })
        ]);
        let rows = [];
        await parquetRead({ file, columns, rowFormat: 'object', onComplete: result => { rows = result; } });
        if (!rows.length) throw new Error('node_profile.parquet has no rows');
        return rows;
    }

    setCanonical(href) {
        let canon = document.querySelector('link[rel="canonical"]');
        if (!canon) {
            canon = document.createElement('link');
            canon.rel = 'canonical';
            document.head.appendChild(canon);
        }
        canon.href = href;
    }

    populateProfile() {
        const node = this.nodeData;
        const TOTAL_NODES = 10000;

        function safeSet(id, value) {
            const el = document.getElementById(id);
            if (el) el.textContent = value;
        }

        // Basic info
        safeSet('nodeAlias', node.alias || 'Unknown Node');
        safeSet('nodePubkey', node.pub_key || 'Unknown');

        // Dynamic per-node SEO title & self-canonical (consolidates alias queries onto pub_key)
        if (node.pub_key) {
            const label = node.alias ? (node.alias + " (" + node.pub_key.slice(0, 10) + "…)") : node.pub_key.slice(0, 16);
            document.title = label + " – Lightning Node Profile | Bitcoin Data Labs";
            this.setCanonical(PROFILE_URL + "?node=" + encodeURIComponent(node.pub_key));
            fetch('static_nodes.json').then(r => r.ok ? r.json() : []).then(list => {
                if (Array.isArray(list) && list.includes(node.pub_key)) {
                    this.setCanonical("https://lightning.bitcoindatalabs.org/nodes/" + encodeURIComponent(node.pub_key) + "/");
                }
            }).catch(() => {});
        }
        
        // Node Type Badges
        const nodeTypeBadgeEl = document.getElementById('nodeTypeBadge');
        if (nodeTypeBadgeEl) nodeTypeBadgeEl.innerHTML = this.renderNodeTypePills(node.node_type);

        // First seen (first channel's block date, YYYYMMDD)
        const sinceEl = document.getElementById('nodeSince');
        const fsw = node.first_seen_week ? String(node.first_seen_week) : '';
        if (sinceEl && /^\d{8}$/.test(fsw)) {
            const d = new Date(Date.UTC(+fsw.slice(0, 4), +fsw.slice(4, 6) - 1, 1));
            sinceEl.textContent = `Since ${d.toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' })}`;
            sinceEl.style.display = 'inline-flex';
        }

        // Entity badge & Role description (Step 3.4 Requirement)
        const entityBadge = document.getElementById('nodeEntityBadge');
        if (entityBadge) {
            if (node.entity) {
                entityBadge.innerHTML = `<i class="fas fa-building"></i> ${escapeHtml(node.entity)}`;
                entityBadge.style.display = 'inline-flex';
            } else {
                entityBadge.style.display = 'none';
            }
        }

        // Client badge and software line: published node_client labels, shown as given (no label logic here)
        const clientSlot = document.getElementById('nodeClientBadge');
        if (clientSlot) {
            const badge = window.createClientBadge ? window.createClientBadge(node) : null;
            clientSlot.replaceChildren(...(badge ? [badge] : []));
            clientSlot.style.display = badge ? 'inline-flex' : 'none';
        }

        const softwareLine = document.getElementById('nodeSoftwareLine');
        if (softwareLine) {
            if (node.version_display) {
                safeSet('nodeSoftwareVersion', node.version_display);
                const info = document.getElementById('nodeSoftwareInfo');
                if (info) {
                    info.title = [node.version_basis,
                        "What anyone can read from this node's public announcement. Release line only, never the patch version."]
                        .filter(Boolean).join('\n');
                }
                softwareLine.style.display = 'block';
            } else {
                softwareLine.style.display = 'none';
            }
        }

        const roleDesc = document.getElementById('nodeRoleDesc');
        if (roleDesc) {
            if (node.role) {
                roleDesc.textContent = node.role;
                roleDesc.style.display = 'block';
            } else {
                roleDesc.style.display = 'none';
            }
        }

        // Contextual Action Buttons (Step 3.4 Requirement)
        const compareBtn = document.getElementById('compareNodeBtn');
        if (compareBtn) {
            const compareQuery = node.alias ? encodeURIComponent(node.alias) : encodeURIComponent(node.pub_key);
            compareBtn.href = `node-comparison.html?nodes=${compareQuery}`;
        }

        const viewInGraphBtn = document.getElementById('viewInGraphBtn');
        if (viewInGraphBtn && node.pub_key) {
            viewInGraphBtn.href = `graph.html?highlight=${encodeURIComponent(node.pub_key)}`;
        }

        // Build full connect address: pubkey@host:port
        let connectAddress = null;
        const addr1 = node.address_1;
        const addr2 = node.address_2;
        let rawAddr = addr1 || addr2 || null;
        if (rawAddr && typeof rawAddr === 'string') {
            if (rawAddr.includes('@')) {
                connectAddress = rawAddr;
            } else {
                connectAddress = `${node.pub_key}@${rawAddr}`;
            }
        }
        this.connectAddress = connectAddress;
        const connectAddrEl = document.getElementById('connectAddress');
        if (connectAddrEl) {
            connectAddrEl.textContent = connectAddress || 'N/A';
        }

        // Quick stats
        safeSet('overallRank', this.formatRank(node.pleb_rank));
        if (this.rankTotal) safeSet('overallRankSub', `of ${this.rankTotal.toLocaleString()} public nodes`);
        const gossipStatus = document.getElementById('gossipStatus');
        if (gossipStatus) {
            const seen = node.in_latest_gossip === true || node.in_latest_gossip === 'true';
            safeSet('gossipStatusText', seen ? 'In latest gossip' : 'Not in latest gossip');
            gossipStatus.classList.toggle('is-stale', !seen);
        }
        safeSet('totalCapacity', node.ftotal_capacity || 'Unknown');
        safeSet('channelCount', this.formatNumber(node.total_channels));
        safeSet('medianChannelSize', this.formatCapacity(node.med_chnl_size));
        if (node.avg_chnl_size) safeSet('avgChannelSub', `Average ${this.formatCapacity(node.avg_chnl_size)}`);
        if (node.node_cap_tier) safeSet('capacityTierSub', `${node.node_cap_tier} tier`);

        // Infrastructure & Specs
        const birthTxEl = document.getElementById('birthTx');
        if (birthTxEl) {
            if (node.birth_chan) {
                const chanId = node.birth_chan;
                birthTxEl.innerHTML = `<a href="https://mempool.space/lightning/channel/${encodeURIComponent(chanId)}" target="_blank" rel="noopener noreferrer" style="color: inherit; text-decoration: underline;">${escapeHtml(node.birth_tx || chanId)}</a>`;
            } else {
                birthTxEl.textContent = node.birth_tx || '-';
            }
        }
        safeSet('address1', node.address_1 || '-');
        safeSet('address2', node.address_2 || '-');

        // Copy buttons visibility under Network Diagnostics
        const copyAddr1 = document.getElementById('copyAddress1Btn');
        if (copyAddr1) copyAddr1.style.display = (node.address_1 && node.address_1 !== '-') ? 'inline-flex' : 'none';

        const copyAddr2 = document.getElementById('copyAddress2Btn');
        if (copyAddr2) copyAddr2.style.display = (node.address_2 && node.address_2 !== '-') ? 'inline-flex' : 'none';


        // Category Counts formatting with colored badges
        const categoryCountsEl = document.getElementById('categoryCounts');
        if (categoryCountsEl) {
            let catObj = null;
            if (node.category_counts) {
                if (typeof node.category_counts === 'object') {
                    catObj = node.category_counts;
                } else if (typeof node.category_counts === 'string') {
                    try {
                        catObj = JSON.parse(node.category_counts.replace(/'/g, '"'));
                    } catch (e) {
                        catObj = null;
                    }
                }
            }

            if (catObj && typeof catObj === 'object') {
                const cats = [
                    { cls: 'freeway', name: 'Freeway', range: '≥ 1 BTC', n: Number(catObj['Freeway'] || 0) },
                    { cls: 'highway', name: 'Highway', range: '1M–100M sats', n: Number(catObj['Highway'] || 0) },
                    { cls: 'myway', name: 'My Way', range: '< 1M sats', n: Number(catObj['My Way'] || catObj['MyWay'] || 0) }
                ];
                const total = cats.reduce((s, c) => s + c.n, 0) || 1;
                categoryCountsEl.innerHTML = `
                    <div class="np-sizebar">
                        ${cats.filter(c => c.n > 0).map(c => `<span class="np-seg np-seg-${c.cls}" style="flex: ${c.n}" title="${c.name} (${c.range}): ${c.n.toLocaleString()} channels"></span>`).join('')}
                    </div>
                    <div class="np-size-legend">
                        ${cats.map(c => `<span><i class="np-dot np-seg-${c.cls}"></i>${c.name} <span class="np-muted">${c.range}</span> <strong>${c.n.toLocaleString()}</strong> <span class="np-muted">(${Math.round(c.n / total * 100)}%)</span></span>`).join('')}
                    </div>
                `;
            } else {
                categoryCountsEl.textContent = '-';
            }
        }

        // Render Command Center Visualizations
        this.renderTopologicalRadar(node);
        this.renderCentralityProgress(node);
        this.renderDiagnosticsAndFees(node);
    }

    renderNodeTypePills(nodeTypeString) {
        if (!nodeTypeString || typeof nodeTypeString !== 'string' || !nodeTypeString.trim()) {
            return `<span class="type-pill pill-pleb" title="Community / Pleb routing node"><i class="fas fa-user-astronaut"></i> Pleb</span>`;
        }

        const types = nodeTypeString.split(',').map(s => s.trim()).filter(Boolean);
        if (types.length === 0) {
            return `<span class="type-pill pill-pleb" title="Community / Pleb routing node"><i class="fas fa-user-astronaut"></i> Pleb</span>`;
        }

        return types.map(type => {
            const lower = type.toLowerCase();
            let pillClass = 'pill-pleb';
            let icon = 'fa-user-astronaut';

            if (lower.includes('exchange')) {
                pillClass = 'pill-exchange';
                icon = 'fa-building-columns';
            } else if (lower.includes('lsp')) {
                pillClass = 'pill-lsp';
                icon = 'fa-bolt';
            } else if (lower.includes('routing')) {
                pillClass = 'pill-routing';
                icon = 'fa-route';
            } else if (lower.includes('wallet')) {
                pillClass = 'pill-wallet';
                icon = 'fa-wallet';
            } else if (lower.includes('payment')) {
                pillClass = 'pill-payment';
                icon = 'fa-credit-card';
            } else if (lower.includes('defi')) {
                pillClass = 'pill-defi';
                icon = 'fa-coins';
            }

            const safeType = escapeHtml(type);
            return `<span class="type-pill ${pillClass}" title="${safeType} Node"><i class="fas ${icon}"></i> ${safeType}</span>`;
        }).join(' ');
    }

    formatRank(rank) {
        if (!rank || rank === null || rank === undefined) return 'N/A';
        return `#${Number(rank).toLocaleString()}`;
    }

    formatCapacity(capacity) {
        if (!capacity || capacity === null || capacity === undefined) return 'N/A';
        const num = Number(capacity);
        if (num >= 100000000) { // 1 BTC
            return `${(num / 100000000).toFixed(1)} BTC`;
        } else if (num >= 1000000) {
            return `${(num / 1000000).toFixed(0)}M sats`;
        } else if (num >= 1000) {
            return `${(num / 1000).toFixed(0)}K sats`;
        }
        return `${num.toLocaleString()} sats`;
    }

    formatNumber(num) {
        if (!num || num === null || num === undefined) return 'N/A';
        return Number(num).toLocaleString();
    }

    formatPagerank(pagerank) {
        if (!pagerank || pagerank === null || pagerank === undefined) return 'N/A';
        return Number(pagerank).toExponential(3);
    }

    setupEventListeners() {
        // Copy pubkey functionality (primary click on icon)
        const copyBtn = document.getElementById('copyPubkeyBtn');
        if (copyBtn) {
            copyBtn.addEventListener('click', () => {
                if (!this.nodeData) return;
                this.copyToClipboard(this.nodeData.pub_key, copyBtn, 'Copy public key');
            });
        }

        // Tooltip actions
        const copyPubkeyAction = document.getElementById('copyPubkeyAction');
        if (copyPubkeyAction) {
            copyPubkeyAction.addEventListener('click', (e) => {
                e.stopPropagation();
                if (!this.nodeData) return;
                const wrapperBtn = document.getElementById('copyPubkeyBtn');
                this.copyToClipboard(this.nodeData.pub_key, wrapperBtn, 'Copy public key');
            });
        }

        const copyConnectAddressAction = document.getElementById('copyConnectAddressAction');
        if (copyConnectAddressAction) {
            copyConnectAddressAction.addEventListener('click', (e) => {
                e.stopPropagation();
                if (!this.connectAddress) {
                    console.warn('No connect address available for this node');
                    return;
                }
                const wrapperBtn = document.getElementById('copyPubkeyBtn');
                this.copyToClipboard(this.connectAddress, wrapperBtn, 'Copy public key', 'Copy connect address');
            });
        }

        // Network Diagnostics copy buttons
        const copyAddr1Btn = document.getElementById('copyAddress1Btn');
        if (copyAddr1Btn) {
            copyAddr1Btn.addEventListener('click', () => {
                if (this.nodeData && this.nodeData.address_1) {
                    this.copyToClipboard(this.nodeData.address_1, copyAddr1Btn, 'Copy Clearnet address');
                }
            });
        }

        const copyAddr2Btn = document.getElementById('copyAddress2Btn');
        if (copyAddr2Btn) {
            copyAddr2Btn.addEventListener('click', () => {
                if (this.nodeData && this.nodeData.address_2) {
                    this.copyToClipboard(this.nodeData.address_2, copyAddr2Btn, 'Copy Tor address');
                }
            });
        }

        const copyConnectAddrBtn = document.getElementById('copyConnectAddrBtn');
        if (copyConnectAddrBtn) {
            copyConnectAddrBtn.addEventListener('click', () => {
                if (this.connectAddress) {
                    this.copyToClipboard(this.connectAddress, copyConnectAddrBtn, 'Copy connect address');
                }
            });
        }
    }

    copyToClipboard(text, buttonEl, defaultTitle, successTitleOverride) {
        if (!text) return;
        navigator.clipboard.writeText(text).then(() => {
            if (!buttonEl) return;
            const icon = buttonEl.querySelector('i');
            const originalClass = icon ? icon.className : null;
            const originalTitle = buttonEl.title || defaultTitle;

            if (icon) icon.className = 'fas fa-check';
            buttonEl.title = successTitleOverride || 'Copied!';

            setTimeout(() => {
                if (icon && originalClass) icon.className = originalClass;
                buttonEl.title = originalTitle;
            }, 1600);
        }).catch(err => {
            console.error('Failed to copy: ', err);
        });
    }

    setupChannelSwitcher() {
        const btnTable = document.getElementById('btnViewTable');
        const btnTreemap = document.getElementById('btnViewTreemap');
        const paneTable = document.getElementById('channelsTablePane');
        const paneTreemap = document.getElementById('channelsTreemapPane');

        if (btnTable && btnTreemap && paneTable && paneTreemap) {
            btnTable.addEventListener('click', () => {
                btnTable.classList.add('active');
                btnTreemap.classList.remove('active');
                paneTable.style.display = 'block';
                paneTreemap.style.display = 'none';
            });

            btnTreemap.addEventListener('click', async () => {
                btnTreemap.classList.add('active');
                btnTable.classList.remove('active');
                paneTable.style.display = 'none';
                paneTreemap.style.display = 'block';
                await this.initializeChannelsTreemap();
            });
        }
    }

    async initializeChannelsTable() {
        const container = document.getElementById('channelsTableContainer');
        if (!container) return;

        if (!this.channelsTableManager) {
            this.channelsTableManager = await this.loadChannelsTableManager();
        }

        if (this.channelsTableManager && this.channelsTableManager.loadAndRenderTable) {
            try {
                const targetKey = this.nodeData ? this.nodeData.pub_key : this.nodeId;
                await this.channelsTableManager.loadAndRenderTable(targetKey);
                const peers = this.channelsTableManager.peerGroupsData ? this.channelsTableManager.peerGroupsData.length : 0;
                const peerEl = document.getElementById('peerCountSub');
                if (peers && peerEl) peerEl.textContent = `with ${peers.toLocaleString()} peers`;
            } catch (error) {
                console.error('Failed to load channels table:', error);
            }
        }
    }

    async initializeChannelsTreemap() {
        const chartContainer = document.getElementById('channelsTreemap');
        if (!chartContainer) return;

        if (!this.chartManager) {
            this.chartManager = await this.loadChannelsManager();
        }

        if (this.chartManager && this.chartManager.loadAndRenderChannelsTreemap) {
            try {
                const targetKey = this.nodeData ? this.nodeData.pub_key : this.nodeId;
                await this.chartManager.loadAndRenderChannelsTreemap(targetKey);
                setTimeout(() => {
                    if (this.chartManager && this.chartManager.chartInstance) {
                        this.chartManager.chartInstance.resize();
                    }
                    if (window.echarts) {
                        const chartInstance = window.echarts.getInstanceByDom(chartContainer);
                        if (chartInstance) chartInstance.resize();
                    }
                }, 80);
            } catch (error) {
                console.error('Failed to load channels treemap:', error);
            }
        }
    }

    // Position on the rank axes: log scale, so #1 / #10 / #100 / #1,000 are evenly spaced.
    // A linear scale puts every top-100 node on the outer ring and hides the differences between measures.
    rankScore(rank) {
        const r = Number(rank);
        if (!r || isNaN(r) || r < 1) return null;
        const n = Math.max(this.rankTotal || 10000, 2);
        return Math.max(0.04, Math.min(1, 1 - Math.log10(r) / Math.log10(n)));
    }

    topPercent(rank) {
        const pct = (Number(rank) / (this.rankTotal || 10000)) * 100;
        return pct < 1 ? `Top ${Math.max(0.1, pct).toFixed(1)}%` : `Top ${Math.ceil(pct)}%`;
    }

    renderTopologicalRadar(node) {
        const svg = document.getElementById('radarSvg');
        const tooltip = document.getElementById('radarTooltip');
        if (!svg) return;

        const cx = 180;
        const cy = 140;
        const radius = 88;
        const n = this.rankTotal || 10000;
        const angleOf = i => -Math.PI / 2 + (i * Math.PI / 3);
        const point = (factor, i) => [cx + radius * factor * Math.cos(angleOf(i)), cy + radius * factor * Math.sin(angleOf(i))];

        // Rings at rank #1,000 / #100 / #10 / #1 (outer); inner rings labelled along the top spoke
        let gridHtml = '';
        [1000, 100, 10, 1].filter(r => r < n).forEach(r => {
            const factor = 1 - Math.log10(r) / Math.log10(n);
            const pts = [0, 1, 2, 3, 4, 5].map(i => point(factor, i).map(v => v.toFixed(1)).join(','));
            gridHtml += `<polygon points="${pts.join(' ')}" class="radar-grid-polygon" />`;
            if (r === 1) return;   // outer ring is #1; its label would sit on the top point
            const [lx, ly] = point(factor, 0);
            gridHtml += `<text x="${(lx + 4).toFixed(1)}" y="${(ly + 10).toFixed(1)}" class="radar-ring-label">#${r.toLocaleString()}</text>`;
        });

        let spokesHtml = '';
        for (let i = 0; i < 6; i++) {
            const [x, y] = point(1, i);
            spokesHtml += `<line x1="${cx}" y1="${cy}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}" class="radar-spoke" />`;
        }

        const dataPts = [];
        const dots = [];
        let labelsHtml = '';
        RANK_MEASURES.forEach((m, i) => {
            const rank = node[m.key];
            const score = this.rankScore(rank) ?? 0.04;
            const [px, py] = point(score, i);
            dataPts.push(`${px.toFixed(1)},${py.toFixed(1)}`);
            const rankStr = this.rankScore(rank) !== null ? `#${Number(rank).toLocaleString()}` : 'Unranked';
            dots.push(`<circle class="radar-dot" cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="4.5" data-idx="${i}"></circle>`);

            // Axis label with the rank underneath
            const [lx, ly] = point(1.17, i);
            const cos = Math.cos(angleOf(i));
            const anchor = Math.abs(cos) < 0.1 ? 'middle' : (cos > 0 ? 'start' : 'end');
            const dy = i === 0 ? -14 : (i === 3 ? 6 : -4);
            labelsHtml += `<text x="${lx.toFixed(1)}" y="${(ly + dy).toFixed(1)}" class="radar-label" text-anchor="${anchor}">` +
                `<tspan x="${lx.toFixed(1)}">${m.short}</tspan>` +
                `<tspan x="${lx.toFixed(1)}" dy="13" class="radar-label-rank">${rankStr}</tspan></text>`;
        });

        svg.innerHTML = `
            ${gridHtml}
            ${spokesHtml}
            <polygon points="${dataPts.join(' ')}" class="radar-polygon" />
            ${dots.join('')}
            ${labelsHtml}
        `;

        if (tooltip) {
            const container = document.getElementById('topologicalRadarContainer');
            svg.querySelectorAll('.radar-dot').forEach(dot => {
                dot.addEventListener('mouseenter', () => {
                    const m = RANK_MEASURES[Number(dot.dataset.idx)];
                    const rank = node[m.key];
                    tooltip.textContent = this.rankScore(rank) !== null
                        ? `${m.name}: #${Number(rank).toLocaleString()} of ${n.toLocaleString()} (${this.topPercent(rank)})`
                        : `${m.name}: unranked`;
                    tooltip.style.opacity = '1';
                    if (container) {
                        const rect = container.getBoundingClientRect();
                        const dotRect = dot.getBoundingClientRect();
                        tooltip.style.left = `${dotRect.left - rect.left + dotRect.width / 2}px`;
                        tooltip.style.top = `${dotRect.top - rect.top}px`;
                    }
                });
                dot.addEventListener('mouseleave', () => { tooltip.style.opacity = '0'; });
            });
        }
    }

    renderCentralityProgress(node) {
        const container = document.getElementById('centralityProgressList');
        if (!container) return;

        container.innerHTML = RANK_MEASURES.map(m => {
            const rank = node[m.key];
            const score = this.rankScore(rank);
            const hasRank = score !== null;
            const pct = hasRank ? (Number(rank) / (this.rankTotal || 10000)) * 100 : null;
            let pctClass = 'pct-standard';
            if (hasRank && pct <= 1) pctClass = 'pct-elite';
            else if (hasRank && pct <= 5) pctClass = 'pct-top';
            else if (hasRank && pct <= 20) pctClass = 'pct-core';

            return `
                <div class="centrality-progress-row">
                    <div class="progress-label-row">
                        <span class="metric-name"><i class="fas ${m.icon}"></i> ${m.name}</span>
                        <div class="metric-rank-group">
                            <span class="metric-rank-val">${hasRank ? `#${Number(rank).toLocaleString()}` : 'Unranked'}</span>
                            ${hasRank ? `<span class="metric-pct-pill ${pctClass}">${this.topPercent(rank)}</span>` : ''}
                        </div>
                    </div>
                    <div class="metric-desc">${m.desc}</div>
                    <div class="progress-track">
                        <div class="progress-fill" style="width: ${hasRank ? Math.round(score * 100) : 0}%;"></div>
                    </div>
                </div>
            `;
        }).join('');
    }

    renderDiagnosticsAndFees(node) {
        const betwRank = Number(node.betweenness_centrality_rank) || 99999;
        const capRank = Number(node.total_capacity_rank) || 99999;
        const plebRank = Number(node.pleb_rank) || 99999;
        const nodeType = (node.node_type || '').toLowerCase();

        let title = 'Independent node';
        let desc = 'Outside the top 500 overall. Most public nodes are in this group.';

        if (betwRank <= 150 && capRank <= 150) {
            title = 'Major routing hub';
            desc = 'Top 150 by both capacity and betweenness: a large share of shortest payment paths can run through this node.';
        } else if (betwRank <= 250) {
            title = 'Routing bridge';
            desc = 'Top 250 by betweenness: sits on many shortest paths between otherwise distant parts of the network.';
        } else if (capRank <= 200) {
            title = 'Large liquidity provider';
            desc = 'Top 200 by capacity: deep channels that can carry large payments.';
        } else if (nodeType.includes('lsp')) {
            title = 'Lightning service provider';
            desc = 'Opens channels to end users and provides inbound liquidity.';
        } else if (nodeType.includes('exchange')) {
            title = 'Exchange node';
            desc = 'Connects an exchange\'s Lightning deposits and withdrawals to the public network.';
        } else if (plebRank <= 500) {
            title = 'Well-connected router';
            desc = 'Top 500 overall on the combined rank.';
        }
        const badgeText = title;

        const personaTitleEl = document.getElementById('personaTitle');
        const personaDescEl = document.getElementById('personaDesc');
        const personaBadgeEl = document.getElementById('nodePersonaBadge');

        if (personaTitleEl) personaTitleEl.textContent = title;
        if (personaDescEl) personaDescEl.textContent = desc;
        if (personaBadgeEl) {
            personaBadgeEl.textContent = badgeText;
            personaBadgeEl.title = desc;
            personaBadgeEl.style.display = 'inline-flex';
        }

        // Fee Policy Benchmark
        const medFeeRateEl = document.getElementById('medFeeRateVal');
        const baseFeeEl = document.getElementById('baseFeeVal');
        const feePillEl = document.getElementById('feeBenchmarkPill');

        const medFee = node.med_fee_rate !== null && node.med_fee_rate !== undefined ? Number(node.med_fee_rate) : null;
        const baseFee = node.med_base_fee !== null && node.med_base_fee !== undefined ? Number(node.med_base_fee) : null;

        if (medFee !== null && !isNaN(medFee)) {
            if (medFeeRateEl) medFeeRateEl.textContent = `${medFee.toLocaleString()} ppm`;
            if (baseFeeEl) baseFeeEl.textContent = `+ ${(baseFee || 0).toLocaleString()} msat base`;

            if (feePillEl) {
                feePillEl.title = 'Low: under 150 ppm · Mid: 150–500 ppm · High: over 500 ppm';
                if (medFee < 150) {
                    feePillEl.className = 'fee-benchmark-pill fee-low';
                    feePillEl.textContent = 'Low';
                } else if (medFee <= 500) {
                    feePillEl.className = 'fee-benchmark-pill fee-comp';
                    feePillEl.textContent = 'Mid';
                } else {
                    feePillEl.className = 'fee-benchmark-pill fee-high';
                    feePillEl.textContent = 'High';
                }
            }
        } else {
            if (medFeeRateEl) medFeeRateEl.textContent = 'N/A';
            if (baseFeeEl) baseFeeEl.textContent = 'N/A';
            if (feePillEl) {
                feePillEl.className = 'fee-benchmark-pill fee-comp';
                feePillEl.textContent = '';
            }
        }
    }

    async loadChannelsManager() {
        try {
            const { default: ChannelsTreemapManager } = await import('./profile-channels.js?v=4.1');
            return new ChannelsTreemapManager();
        } catch (error) {
            console.error('Failed to load channels manager:', error);
            return null;
        }
    }

    async loadChannelsTableManager() {
        try {
            console.log('NodeProfileManager: Importing profile-channels-table.js...');
            const { default: ChannelsTableManager } = await import('./profile-channels-table.js?v=4.1');
            console.log('NodeProfileManager: ChannelsTableManager imported successfully');
            const manager = new ChannelsTableManager();
            console.log('NodeProfileManager: ChannelsTableManager instance created');
            return manager;
        } catch (error) {
            console.error('NodeProfileManager: Failed to load channels table manager:', error);
            return null;
        }
    }

    showProfile() {
        document.getElementById('loading').style.display = 'none';
        document.getElementById('nodeLookup').hidden = true;
        document.getElementById('profileContent').style.display = 'block';
        if (!this.channelsTableLoaded) {
            this.channelsTableLoaded = true;
            this.initializeChannelsTable();
        }
    }

    showLookup() {
        document.getElementById('loading').style.display = 'none';
        document.getElementById('profileContent').style.display = 'none';
        document.getElementById('nodeLookup').hidden = false;
    }

    setLookupCopy(title, message) {
        document.getElementById('lookupTitle').textContent = title;
        document.getElementById('lookupMessage').textContent = message;
        document.getElementById('lookupActions').hidden = false;
    }

    // ?node= matches nothing: explain why, keep the page out of the index, offer the search
    showNotFound(rows) {
        document.title = 'Node Not Found – Lightning Node Lookup | Bitcoin Data Labs';
        const robots = document.createElement('meta');
        robots.name = 'robots';
        robots.content = 'noindex, follow';
        document.head.appendChild(robots);

        const lookup = this.createLookup();
        lookup.setRows(rows);
        lookup.renderCount();

        const id = this.nodeId;
        const hasClosest = lookup.renderChips(id);
        const shown = id.length > 40 ? `${id.slice(0, 16)}…${id.slice(-8)}` : id;
        let message = `No alias or public key matches “${shown}”. Aliases change, so try part of the name or the pubkey.`;
        if (isFullPubkey(id)) {
            message = `${shown} has no public channels in our data. It may be new, closed, or using only private channels.`;
        } else if (/^0[23][0-9a-f]{30,}$/i.test(id)) {
            message = `“${shown}” looks like a public key, but it has ${id.length} characters instead of 66. Check that it was copied in full.`;
        } else if (hasClosest) {
            message = `No node is named exactly “${shown}”. Pick one of the closest matches below, or search again.`;
        }
        this.setLookupCopy('Node not found in the current gossip snapshot', message);
        this.showLookup();
    }

    // The data didn't load, which says nothing about the node: no noindex here, or a network blip
    // while a crawler renders the page would drop a valid profile from the index.
    showLoadFailure() {
        this.setLookupCopy("Couldn't load node data", 'The node data did not download. Check your connection and try again.');
        document.getElementById('lookupSearch').hidden = true;
        const retry = document.getElementById('lookupRetry');
        retry.hidden = false;
        retry.addEventListener('click', () => window.location.reload());
        this.showLookup();
    }
}

// Initialize when DOM is loaded
document.addEventListener('DOMContentLoaded', () => {
    new NodeProfileManager();
});