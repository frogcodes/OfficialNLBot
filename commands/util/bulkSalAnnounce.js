const { SlashCommandBuilder, PermissionFlagsBits } = require("discord.js");
const { google } = require("googleapis");
const fs = require("fs");
const path = require("path");
const { announceSalary } = require("./salannounce.js");

// ─── CONFIG ──────────────────────────────────────────────────────────────────
const SHEET_ID = process.env.enrollmentSheetId;
const CREDENTIALS = process.env.credentials;

const ADMISSIONS_TEAM_ROLE_ID = "1181050438926209082";
// Players with this role are already announced/rostered — skip them.
const PLAYER_SKIP_ROLE_ID = "1337882326566440960"; // Processed role

// Default tab holding the "Discord Name" / "Salary" list. Override per run with
// the `tab` command option. The Discord Name and Salary columns are detected
// from the header row, so their exact column letters don't matter.
const DEFAULT_TAB = "Sal Announcement or some";

// Pause between announcements so a bulk run doesn't trip Discord's rate limits.
const DELAY_BETWEEN = 4000;

// playerMMRs.json maps player ID → salary and feeds the daily tier-adjust job.
// announceSalary() already records everyone it announces; we use this to
// backfill already-processed players who were skipped (see the skip branch).
const PLAYER_MMRS_PATH = path.join(__dirname, "../../data/playerMMRs.json");
// ─────────────────────────────────────────────────────────────────────────────

const auth = new google.auth.GoogleAuth({
  keyFile: CREDENTIALS,
  scopes: ["https://www.googleapis.com/auth/spreadsheets"],
});

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Normalize a sheet "Discord Name" cell to a bare lowercase username
// (drops a leading @ and surrounding whitespace).
function normalizeName(value) {
  return String(value || "")
    .trim()
    .replace(/^@/, "")
    .trim()
    .toLowerCase();
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName("sal-announce-sheet")
    .setDescription(
      "Bulk sal-announce every non-player in the admissions sheet list",
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addStringOption((option) =>
      option
        .setName("tab")
        .setDescription(
          `Sheet tab with the Discord Name + Salary list (default: ${DEFAULT_TAB})`,
        )
        .setRequired(false),
    ),

  async execute(interaction) {
    await interaction.deferReply({ ephemeral: true });

    // Permission: admissions team only (same gate as /sal-announce).
    const invoker = await interaction.guild.members
      .fetch(interaction.user.id)
      .catch(() => null);

    if (!invoker || !invoker.roles.cache.has(ADMISSIONS_TEAM_ROLE_ID)) {
      return interaction.editReply({
        content: "You are not an admissions team member!",
      });
    }

    if (!SHEET_ID || !CREDENTIALS) {
      return interaction.editReply({
        content: "Error: missing enrollmentSheetId or credentials env vars.",
      });
    }

    const tab = interaction.options.getString("tab") || DEFAULT_TAB;

    // A1 notation requires the sheet name wrapped in single quotes when it
    // contains spaces/special chars; internal single quotes are doubled.
    const quotedTab = `'${tab.replace(/'/g, "''")}'`;

    try {
      const authClient = await auth.getClient();
      const sheets = google.sheets({ version: "v4", auth: authClient });

      const resp = await sheets.spreadsheets.values.get({
        spreadsheetId: SHEET_ID,
        range: `${quotedTab}!A:Z`,
      });

      const rows = resp.data.values || [];
      if (rows.length === 0) {
        return interaction.editReply({
          content: `No data found in tab "${tab}".`,
        });
      }

      // Locate the header row + the Discord Name / Salary columns.
      let headerRowIdx = -1;
      let nameCol = -1;
      let salCol = -1;
      for (let r = 0; r < rows.length; r++) {
        const cells = rows[r].map((c) =>
          String(c || "")
            .trim()
            .toLowerCase(),
        );
        const n = cells.findIndex(
          (c) => c.includes("discord") || c === "name" || c.includes("name"),
        );
        const s = cells.findIndex((c) => c.includes("salary") || c === "sal");
        if (n !== -1 && s !== -1) {
          headerRowIdx = r;
          nameCol = n;
          salCol = s;
          break;
        }
      }

      if (headerRowIdx === -1) {
        return interaction.editReply({
          content: `Could not find "Discord Name" and "Salary" columns in tab "${tab}". Pass the correct tab with the \`tab\` option.`,
        });
      }

      // Build the work list from the rows after the header.
      const entries = [];
      for (let r = headerRowIdx + 1; r < rows.length; r++) {
        const name = normalizeName(rows[r][nameCol]);
        const salRaw = String(rows[r][salCol] ?? "").trim();

        // Skip placeholder/blank name rows (empty, or just an "@").
        if (!name) continue;

        // Skip rows with no salary yet ("No Sal" or blank).
        if (salRaw === "" || /^no\s*sal/i.test(salRaw)) {
          entries.push({ name, noSal: true });
          continue;
        }

        const sal = Number(salRaw);
        if (Number.isNaN(sal)) {
          entries.push({ name, bad: true });
        } else {
          entries.push({ name, sal });
        }
      }

      if (entries.length === 0) {
        return interaction.editReply({
          content: `No name/salary rows found under the header in "${tab}".`,
        });
      }

      await interaction.editReply({
        content: `Processing ${entries.length} row(s) from "${tab}"...`,
      });

      // Full member cache for username lookups.
      await interaction.guild.members.fetch();
      const byUsername = new Map();
      interaction.guild.members.cache.forEach((m) => {
        byUsername.set(m.user.username.toLowerCase(), m);
      });

      // Snapshot of who's already recorded in playerMMRs.json, so we only
      // backfill skipped (already-processed) players who are missing from it.
      let existingMMRs = {};
      try {
        existingMMRs = JSON.parse(
          await fs.promises.readFile(PLAYER_MMRS_PATH, "utf8"),
        );
      } catch {}
      const backfillMMRs = {}; // id -> sal, flushed to disk after the loop

      const announced = [];
      const reannounced = [];
      const skippedPlayers = [];
      const backfilled = [];
      const skippedNoSal = [];
      const notFound = [];
      const badRows = [];
      const errors = [];

      for (const entry of entries) {
        if (entry.noSal) {
          skippedNoSal.push(entry.name);
          continue;
        }
        if (entry.bad) {
          badRows.push(entry.name);
          continue;
        }

        const member = byUsername.get(entry.name);
        if (!member) {
          notFound.push(entry.name);
          continue;
        }

        // Already a player. Normally we don't re-announce, but if the sheet
        // salary differs from what's on record in playerMMRs.json, re-announce
        // so their roles/tier and stored MMR update to the new value.
        if (member.roles.cache.has(PLAYER_SKIP_ROLE_ID)) {
          const hasRecord = member.id in existingMMRs;
          const recorded = hasRecord ? Number(existingMMRs[member.id]) : null;

          if (hasRecord && Number.isFinite(recorded) && recorded !== entry.sal) {
            try {
              const { tier } = await announceSalary(
                interaction.guild,
                member,
                entry.sal,
              );
              reannounced.push(
                `${entry.name} — ${recorded} → ${entry.sal} (${tier})`,
              );
              // announceSalary() rewrites playerMMRs on disk; keep our
              // in-loop snapshot in sync for any duplicate rows.
              existingMMRs[member.id] = entry.sal;
            } catch (err) {
              console.error(`[sal-announce-sheet] re-announce ${entry.name}:`, err);
              errors.push(`${entry.name}: ${err.message}`);
            }
            await delay(DELAY_BETWEEN);
            continue;
          }

          // Same salary (or no numeric record yet) → skip. Backfill the daily
          // tier-adjust job's record if they're missing from playerMMRs.json.
          skippedPlayers.push(entry.name);
          if (!hasRecord && !(member.id in backfillMMRs)) {
            backfillMMRs[member.id] = entry.sal;
            backfilled.push(`${entry.name} — ${entry.sal}`);
          }
          continue;
        }

        try {
          const { tier } = await announceSalary(
            interaction.guild,
            member,
            entry.sal,
          );
          announced.push(`${entry.name} — ${entry.sal} (${tier})`);
        } catch (err) {
          console.error(`[sal-announce-sheet] ${entry.name}:`, err);
          errors.push(`${entry.name}: ${err.message}`);
        }

        await delay(DELAY_BETWEEN);
      }

      // Flush backfilled salaries for skipped players. Re-read fresh first so
      // we don't clobber the entries announceSalary() wrote during the loop,
      // and still only add IDs that aren't already present.
      if (Object.keys(backfillMMRs).length) {
        let current = {};
        try {
          current = JSON.parse(
            await fs.promises.readFile(PLAYER_MMRS_PATH, "utf8"),
          );
        } catch {}
        for (const [id, sal] of Object.entries(backfillMMRs)) {
          if (!(id in current)) current[id] = sal;
        }
        try {
          await fs.promises.writeFile(
            PLAYER_MMRS_PATH,
            JSON.stringify(current, null, 2),
          );
        } catch (err) {
          console.error("[sal-announce-sheet] failed writing playerMMRs:", err);
          errors.push(`playerMMRs write: ${err.message}`);
        }
      }

      // Build a compact summary (lists truncated to keep under Discord limits).
      const cap = (arr, n = 25) =>
        arr.length > n
          ? `${arr.slice(0, n).join(", ")} …(+${arr.length - n} more)`
          : arr.join(", ");

      const lines = [
        `**Sal-announce sheet run complete** (tab "${tab}")`,
        `✅ Announced: **${announced.length}**`,
        `🔁 Re-announced (salary changed): **${reannounced.length}**`,
        `⏭️ Skipped (already players): **${skippedPlayers.length}**`,
        `💾 Backfilled MMR (skipped, were missing): **${backfilled.length}**`,
        `⏭️ Skipped (No Sal / blank): **${skippedNoSal.length}**`,
        `❓ Not found in server: **${notFound.length}**`,
        `⚠️ Bad salary rows: **${badRows.length}**`,
        `❌ Errors: **${errors.length}**`,
      ];
      if (announced.length) lines.push(`\n**Announced:** ${cap(announced)}`);
      if (reannounced.length)
        lines.push(`**Re-announced:** ${cap(reannounced)}`);
      if (skippedPlayers.length)
        lines.push(`**Skipped (players):** ${cap(skippedPlayers)}`);
      if (backfilled.length)
        lines.push(`**Backfilled MMR:** ${cap(backfilled)}`);
      if (skippedNoSal.length)
        lines.push(`**Skipped (No Sal):** ${cap(skippedNoSal)}`);
      if (notFound.length) lines.push(`**Not found:** ${cap(notFound)}`);
      if (badRows.length) lines.push(`**Bad salary:** ${cap(badRows)}`);
      if (errors.length) lines.push(`**Errors:** ${cap(errors)}`);

      let summary = lines.join("\n");
      if (summary.length > 1900) summary = summary.slice(0, 1900) + "…";

      // The run can be long; the interaction token may have expired, so fall
      // back to a channel message if editing the reply fails.
      try {
        await interaction.editReply({ content: summary });
      } catch {
        await interaction.channel.send(`<@${interaction.user.id}>\n${summary}`);
      }
    } catch (error) {
      console.error("Error in sal-announce-sheet command:", error);
      try {
        await interaction.editReply({
          content: `Error: ${error.message || "unexpected error"}`,
        });
      } catch {
        await interaction.channel.send(
          `<@${interaction.user.id}> Error: ${error.message || "unexpected error"}`,
        );
      }
    }
  },
};
