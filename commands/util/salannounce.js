const { SlashCommandBuilder, EmbedBuilder } = require("discord.js");
const { DateTime } = require("luxon");
const fs = require("fs");
const path = require("path");
const { faRoles, leagueRoles } = require("../../data/roles.json");

const ADMISSIONS_TEAM_ROLE_ID = "1181050438926209082";
const SAL_ANNOUNCE_CHANNEL = "1224920912386723840";
const PROCESSED_ROLE = "1337882326566440960";
const rfaRole = "1198452739378786324";
const faLeagueRole = "1470322091902373909";
const noReqsRole = "1470322130812932128";

async function getTier(sal) {
  console.log(sal);
  try {
    const filePath = path.join(__dirname, "../../data/ranges.json");
    const jsonData = await fs.promises.readFile(filePath, "utf8");
    const data = JSON.parse(jsonData);
    const { delta, beta, alpha, apex, omega } = data;
    console.log("Loaded tiers:", { omega, delta, beta, alpha, apex });

    if (sal < delta) return "Omega";
    else if (sal < beta) return "Delta";
    else if (sal < alpha) return "Beta";
    else if (sal < apex) return "Alpha";
    else return "Apex";
  } catch (err) {
    console.error("Error:", err);
  }
}

/**
 * Core salary-announce logic, shared by the /sal-announce command and the bulk
 * sheet command (/sal-announce-sheet). Gives the pre-draft FA/tier/Processed
 * roles, sets the "<sal> | <name> | FA" nickname, records the salary, and posts
 * to the announce channel.
 *
 * @param {Guild} guild   the guild the player is in
 * @param {GuildMember} player  the resolved member to announce
 * @param {number} sal    the salary
 * @returns {Promise<{ tier: string, newNickname: string }>}
 * @throws if the announce channel is missing or the tier can't be determined
 */
async function announceSalary(guild, player, sal) {
  const channel = await guild.channels.fetch(SAL_ANNOUNCE_CHANNEL);
  if (!channel) {
    throw new Error("sal announcement channel not found");
  }

  const tier = await getTier(sal);
  if (!tier || !(tier in leagueRoles)) {
    throw new Error(`could not determine tier (${tier})`);
  }

  const tierRoleToGive = leagueRoles[tier];
  const FArole = faRoles[tier];

  // ── PRE-DRAFT (current): give the tier FA role (not RFA), the tier league
  //    role, and Processed; clear the no-requirements role. ──────────────
  await player.roles.add(FArole);
  await player.roles.add(PROCESSED_ROLE);
  await player.roles.add(tierRoleToGive);
  await player.roles.remove(noReqsRole);

  // ── IN-SEASON (RFA) alternative — comment out the FA block above and
  //    uncomment this to give the RFA role instead: ──────────────────────
  // await player.roles.add(rfaRole);
  // await player.roles.add(PROCESSED_ROLE);
  // await player.roles.add(tierRoleToGive);
  // await player.roles.remove(noReqsRole);

  // ── PRE-DRAFT (current): "<sal> | <name> | FA" ─────────────────────────
  // Preserve any trailing 🌟/🏆 emojis. Re-running is safe: strip a prior
  // "<sal> | " prefix and any trailing "FA" / "RFA MM/DD" tag first.
  let raw = player.displayName;

  // Pull off trailing award emojis so they stay at the very end.
  const emojiMatch = raw.match(/\s*([🌟🏆]+)\s*$/u);
  const trailingEmojis = emojiMatch ? emojiMatch[1] : "";
  if (emojiMatch) raw = raw.slice(0, emojiMatch.index);

  // Split on "|" and clean each segment.
  let parts = raw
    .split("|")
    .map((s) => s.trim())
    .filter(Boolean);

  // Drop a leading pure-number segment (an existing salary prefix).
  if (parts.length > 1 && /^\d+$/.test(parts[0])) parts.shift();

  // Drop trailing FA / RFA tags (e.g. "FA", "RFA", "RFA 12/29").
  while (
    parts.length > 1 &&
    /^(FA|RFA(\s*\d{1,2}\/\d{1,2})?)$/i.test(parts[parts.length - 1])
  ) {
    parts.pop();
  }

  const baseName = parts.join(" | ").trim() || raw.trim();

  // Prefer "<sal> | <name> | FA". If the salary prefix pushes it past
  // Discord's 32-char nickname limit, drop the salary rather than shortening
  // the name; only trim the name as a last resort if it's still too long.
  const suffix = ` | FA`;
  const emojiSuffix = trailingEmojis ? ` ${trailingEmojis}` : "";
  const withSal = `${sal} | ${baseName}${suffix}${emojiSuffix}`;
  const noSal = `${baseName}${suffix}${emojiSuffix}`;

  let newNickname;
  if (withSal.length <= 32) {
    newNickname = withSal;
  } else if (noSal.length <= 32) {
    newNickname = noSal;
  } else {
    const maxNameLen = 32 - suffix.length - emojiSuffix.length;
    const trimmed =
      maxNameLen > 0 ? baseName.slice(0, maxNameLen).trim() : baseName;
    newNickname = `${trimmed}${suffix}${emojiSuffix}`;
  }

  // ── IN-SEASON (RFA) alternative — comment out the pre-draft nickname above
  //    and uncomment this to switch back to "<name> | RFA MM/DD": ──────────
  // const nowET = DateTime.now().setZone("America/New_York").startOf("day");
  // const daysUntilMonday = (8 - nowET.weekday) % 7 || 7; // next Monday
  // const nextMonday = nowET.plus({ days: daysUntilMonday });
  // const formatted = nextMonday.toFormat("MM/dd");
  // const withoutRFA = player.displayName.replace(
  //   /\s*RFA\s*\d{2}\/\d{2}\s*/,
  //   "",
  // );
  // const rfaMatch = withoutRFA.match(/^(.*?)\s*([🌟🏆]+)?\s*$/u);
  // const rfaBase = rfaMatch ? rfaMatch[1].trim() : withoutRFA.trim();
  // const rfaEmojis = rfaMatch && rfaMatch[2] ? rfaMatch[2] : "";
  // const newNickname = `${rfaBase} | RFA ${formatted}${rfaEmojis ? " " + rfaEmojis : ""}`;

  try {
    await player.setNickname(newNickname);
  } catch (err) {
    console.log(err);
  }

  let data = {};
  const filePath = path.join(__dirname, "../../data/playerMMRs.json");
  try {
    const file = await fs.promises.readFile(filePath, "utf8");
    data = JSON.parse(file);
  } catch (err) {}

  data[player.id] = sal;

  await fs.promises.writeFile(filePath, JSON.stringify(data, null, 2));

  channel.send(`<@${player.id}> ${sal}`);

  return { tier, newNickname };
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName("sal-announce")
    .setDescription("Salary Announce a player!")
    .addUserOption((option) =>
      option
        .setName("player")
        .setDescription("player to sal")
        .setRequired(true),
    )
    .addStringOption((option) =>
      option
        .setName("salary")
        .setDescription("what salary is this player?")
        .setRequired(true),
    ),

  async execute(interaction) {
    await interaction.deferReply({
      content: `Calculating...`,
      ephemeral: true,
    });
    const i = await interaction.guild.members.fetch(interaction.user.id);
    if (!i.roles.cache.has(ADMISSIONS_TEAM_ROLE_ID)) {
      return interaction.editReply({
        content: "You are not an admissions team member!",
        ephemeral: true,
      });
    }

    const sal = Number(interaction.options.getString("salary"));
    const p = interaction.options.getUser("player");
    const player = await interaction.guild.members.fetch(p.id);

    try {
      const { tier } = await announceSalary(interaction.guild, player, sal);
      return interaction.editReply({
        content: `Salary announced for <@${player.id}> as ${sal} (Tier: ${tier}).`,
        ephemeral: true,
      });
    } catch (err) {
      return interaction.editReply({
        content: `Error: ${err.message}`,
        ephemeral: true,
      });
    }
  },

  // Exported so the bulk sheet command can reuse the exact same behavior.
  announceSalary,
};
