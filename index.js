
const { Client, GatewayIntentBits, EmbedBuilder } = require('discord.js');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

// ==========================================
// 🛠 你的設定區域 (請直接在引號內填入資訊)
// ==========================================
const HYPIXEL_API_KEY = "你的_HYPIXEL_API_KEY_貼在這裡";
const DISCORD_BOT_TOKEN = "你的_DISCORD_BOT_TOKEN_貼在這裡";
const DISCORD_CHANNEL_ID = "你的_DISCORD_CHANNEL_ID_貼在這裡";
// ==========================================

const DATA_FILE = path.join(__dirname, 'players.json');
const HYPIXEL_API_BASE = "https://api.hypixel.net/";
const MOJANG_API_BASE = "https://api.mojang.com/users/profiles/minecraft/";
const POLLING_INTERVAL_MS = 10000; 
const HYPIXEL_RATE_LIMIT_MS = 1500; 

let requestQueue = [];
let isProcessingQueue = false;
let player_data = {};

// 啟動前檢查
console.log("--- 啟動檢查 ---");
console.log("API Key 設定:", HYPIXEL_API_KEY.includes("貼在這裡") ? "❌ 未設定" : "✅ 已設定");
console.log("Discord Token 設定:", DISCORD_BOT_TOKEN.includes("貼在這裡") ? "❌ 未設定" : "✅ 已設定");
console.log("頻道 ID 設定:", DISCORD_CHANNEL_ID.includes("貼在這裡") ? "❌ 未設定" : "✅ 已設定");
console.log("---------------");

async function processQueue() {
    if (isProcessingQueue || requestQueue.length === 0) return;
    isProcessingQueue = true;

    while (requestQueue.length > 0) {
        const { baseURL, endpoint, params, resolve, reject } = requestQueue.shift();
        try {
            let res;
            if (baseURL === HYPIXEL_API_BASE) {
                res = await axios.get(`${baseURL}${endpoint}`, { params: { key: HYPIXEL_API_KEY, ...params }, timeout: 5000 });
            } else if (baseURL === MOJANG_API_BASE) {
                res = await axios.get(`${baseURL}${endpoint}`, { timeout: 5000 });
            } else {
                throw new Error("Unknown API Base URL");
            }
            resolve(res.data);
        } catch (e) {
            reject(e);
        }
        await new Promise(r => setTimeout(r, HYPIXEL_RATE_LIMIT_MS));
    }
    isProcessingQueue = false;
}

async function fetchAPI(baseURL, endpoint, params = {}) {
    return new Promise((resolve, reject) => {
        requestQueue.push({ baseURL, endpoint, params, resolve, reject });
        processQueue();
    });
}

const BEDWARS_MODES = {
    "BEDWARS_EIGHT_ONE": "solo", "BEDWARS_EIGHT_TWO": "doubles",
    "BEDWARS_FOUR_THREE": "3v3v3v3", "BEDWARS_FOUR_FOUR": "fours",
    "BEDWARS_TWO_FOUR": "4v4"
};

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildMessages] });

function loadData() { if (fs.existsSync(DATA_FILE)) { player_data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); console.log(`[SYSTEM] Loaded ${Object.keys(player_data).length} players.`); } }
function saveData() { fs.writeFileSync(DATA_FILE, JSON.stringify(player_data, null, 2)); }

async function getUuid(ign) {
    try {
        const res = await fetchAPI(MOJANG_API_BASE, ign);
        return res.id;
    } catch (e) {
        return null;
    }
}

function formatRank(p) {
    let r = p.newPackageRank || p.rank || p.packageRank;
    if (p.prefix) return p.prefix.replace(/§[0-9a-fk-r]/g, '');
    if (r === "MVP_PLUS" || r === "SUPERSTAR") return `MVP${r === "SUPERSTAR" ? "++" : "+"}`;
    return r ? r.replace(/_/g, '') : "";
}

function cleanName(str) { if (!str) return "Default"; return str.split('_').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' '); }

async function startTracking(ign, channel) {
    const uuid = await getUuid(ign);
    if (!uuid) return channel.send(`❌ Player not found: **${ign}**`);
    const [playerRes, guildRes] = await Promise.all([
        fetchAPI(HYPIXEL_API_BASE, 'player', { uuid }),
        fetchAPI(HYPIXEL_API_BASE, 'guild', { player: uuid })
    ]);
    let lastGexp = 0, guildId = null;
    if (guildRes?.guild) { guildId = guildRes.guild._id; const member = guildRes.guild.members.find(m => m.uuid === uuid); lastGexp = Object.values(member?.expHistory || {}).reduce((a, b) => a + b, 0); }
    const bw = playerRes?.player?.stats?.Bedwars || {};
    const cosmetics = { "Kill Message": cleanName(bw.active_killmessage), "Final Kill Effect": cleanName(bw.active_deathcry), "Victory Dance": cleanName(bw.active_victorydance), "Wood Type": cleanName(bw.active_wood_type), "Shopkeeper": cleanName(bw.active_shopkeeper_skin) };
    player_data[uuid] = { ign, uuid, guildId, last_wins: -1, last_winstreak: -1, local_winstreak: 0, last_gexp: lastGexp, cosmetics, current_map: null, current_mode: null, last_status: "NOT_IN_GAME" };
    saveData();
    const cosList = Object.entries(cosmetics).map(([k, v]) => `• **${k}**: \`${v}\``).join('\n');
    channel.send({ embeds: [new EmbedBuilder().setTitle(`🚀 Sniper Radar Active: ${ign}`).setDescription(`**[Denick Fingerprints]**\n${cosList}`).setColor(0xFF0000)] });
}

async function findMapViaGuild(guildId, targetUuid, limit = 2) {
    const guildRes = await fetchAPI(HYPIXEL_API_BASE, 'guild', { id: guildId });
    if (!guildRes?.guild) return null;
    const members = guildRes.guild.members.filter(m => m.uuid !== targetUuid).slice(0, limit);
    for (const member of members) {
        const status = await fetchAPI(HYPIXEL_API_BASE, 'status', { uuid: member.uuid });
        if (status?.session?.online && status.session.gameType === "BEDWARS" && status.session.map) return { map: status.session.map, mode: BEDWARS_MODES[status.session.mode] || status.session.mode };
    }
    return null;
}

async function monitor() {
    try {
        const channel = await client.channels.fetch(DISCORD_CHANNEL_ID);
        if (!channel) {
            console.error("❌ 錯誤：找不到指定的 Discord 頻道，請檢查 ID 是否正確。");
            return;
        }
        
        while (true) {
            const trackedUuids = Object.keys(player_data);
            if (trackedUuids.length === 0) {
                await new Promise(r => setTimeout(r, POLLING_INTERVAL_MS));
                continue;
            }

            for (const uuid of trackedUuids) {
                const data = player_data[uuid];
                const playerRes = await fetchAPI(HYPIXEL_API_BASE, 'player', { uuid });
                const statusRes = await fetchAPI(HYPIXEL_API_BASE, 'status', { uuid });
                const guildRes = await fetchAPI(HYPIXEL_API_BASE, 'guild', { player: uuid });

                if (!playerRes || !playerRes.player) continue;

                const p = playerRes.player, stats = p.stats?.Bedwars || {}, ach = p.achievements || {};
                const currentWins = stats.wins_bedwars || ach.bedwars_wins || 0, currentLevel = ach.bedwars_level || 0, currentRank = formatRank(p);
                const apiWS = stats.winstreak, isHidden = apiWS === undefined || apiWS === null;
                let currentGexp = data.last_gexp;
                if (guildRes?.guild) { const member = guildRes.guild.members.find(m => m.uuid === uuid); currentGexp = Object.values(member?.expHistory || {}).reduce((a, b) => a + b, 0); }
                const session = statusRes?.session;
                let detectedMap = session?.map, detectedMode = BEDWARS_MODES[session?.mode] || session?.mode, isNicked = !session?.online;

                if (isNicked && data.guildId) { 
                    const proxy = await findMapViaGuild(data.guildId, uuid, 2);
                    if (proxy) { detectedMap = proxy.map; detectedMode = proxy.mode; }
                }

                if (detectedMap) { data.current_map = detectedMap; data.current_mode = detectedMode; }

                const winChanged = data.last_wins !== -1 && currentWins > data.last_wins, gexpChanged = data.last_gexp !== 0 && currentGexp > data.last_gexp;
                if (winChanged || gexpChanged) {
                    const oldWS = isHidden ? data.local_winstreak : data.last_winstreak;
                    if (isHidden && winChanged) data.local_winstreak += (currentWins - data.last_wins);
                    const newWS = isHidden ? data.local_winstreak : apiWS;
                    let msg = winChanged ? `<:small_blue_triangle:1052377700976820314> \`[${currentLevel}✫]\` \`[${currentRank}]\` **${data.ign}** won in **${data.current_mode || "unknown"}** (\`+${currentWins - data.last_wins}\` wins)` : `<:small_blue_triangle:1052377700976820314> \`[${currentLevel}✫]\` \`[${currentRank}]\` **${data.ign}** game ended (GEXP)`;
                    if (isNicked) msg += ` **[NICKED]**`;
                    await channel.send(msg);
                    if (newWS > oldWS) await channel.send(`◆ \`[${currentLevel}✫]\` \`[${currentRank}]\` **${data.ign}** winstreak\nchanged: ${oldWS} -> ${newWS}\n**Mode**: **${data.current_mode || "unknown"}** | **Map**: **${data.current_map || "unknown"}**`);
                    data.last_wins = currentWins; data.last_winstreak = apiWS || 0; data.last_gexp = currentGexp; saveData();
                }
                if (detectedMap && data.last_status !== "IN_GAME") {
                    const ws = isHidden ? `${data.local_winstreak} (Local)` : (apiWS || 0);
                    await channel.send(`<:small_blue_triangle:1052377700976820314> \`[${currentLevel}✫]\` \`[${currentRank}]\` **${data.ign}** entered **${detectedMode}** on **${detectedMap}** (Winstreak: \`${ws}\`) ${isNicked ? '**[VIA PROXY]**' : ''}`);
                    data.last_status = "IN_GAME";
                } else if (!detectedMap) { data.last_status = "NOT_IN_GAME"; }
            }
            await new Promise(r => setTimeout(r, POLLING_INTERVAL_MS));
        }
    } catch (error) {
        console.error("❌ 發生錯誤：", error.message);
        if (error.message.includes("404")) {
            console.error("💡 提示：這通常是因為 DISCORD_CHANNEL_ID 填寫錯誤。請確保 ID 是一串純數字，不要包含斜線或 URL。");
        }
    }
}

client.on('clientReady', () => { 
    console.log(`[SYSTEM] Bedwars Sniper Tracker ULTIMATE Online`); 
    loadData(); 
    monitor(); 
});

client.on('messageCreate', async m => {
    if (m.author.bot || m.channel.id !== DISCORD_CHANNEL_ID) return;
    const args = m.content.split(' ');
    const command = args[0].toLowerCase();
    if (command === '!track') await startTracking(args[1], m.channel);
    if (command === '!list') m.reply(`📋 Tracking: ${Object.values(player_data).map(p=>p.ign).join(', ') || 'None'}`);
    if (command === '!untrack') { const uuid = await getUuid(args[1]); if (uuid) { delete player_data[uuid]; saveData(); m.reply(`❌ Removed ${args[1]}`); } }
    if (command === '!denick') {
        const query = args.slice(1).join(' ').toLowerCase();
        if (!query) return m.reply("Usage: `!denick <keyword>` (e.g., !denick Wrapped)");
        const matches = Object.values(player_data).filter(p => Object.values(p.cosmetics).some(c => c.toLowerCase().includes(query)));
        if (matches.length > 0) m.reply(`🔍 **Potential Matches Found:**\n${matches.map(p => `• **${p.ign}** matches your query!`).join('\n')}`);
        else m.reply("❌ No matches found in your tracking list.");
    }
});

if (DISCORD_BOT_TOKEN.includes("貼在這裡")) {
    console.error("❌ 錯誤：你還沒有在程式碼中填入 Discord Token！");
} else {
    client.login(DISCORD_BOT_TOKEN).catch(e => {
        console.error("❌ 登入失敗：", e.message);
    });
}
