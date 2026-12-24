const {
  SlashCommandBuilder,
  PermissionFlagsBits,
  ChannelType,
} = require("discord.js");

// ─── CONFIG ──────────────────────────────────────────────────────────────────
// Role that marks someone as already enrolled. People with this role are NOT
// pinged.
const ENROLLED_ROLE_ID = "1337883747629928611";

// The call-to-action sent with each batch of pings. Edit freely.
const ENROLL_MESSAGE =
  "📋 **Nature League enrollment is open!**\n" +
  "You're not enrolled yet — run `/enroll` to submit your tracker(s) and sign up for the season.\n" +
  "Need help? Open an admissions ticket: https://discord.com/channels/1181050438750060584/1238989734886244352";

// How many users to @-mention per message. Kept well under Discord's 2000-char
// limit and its 100-mention-per-message ping cap.
const MENTIONS_PER_MESSAGE = 1;

// Pause between batch messages (ms) to stay friendly with rate limits.
const DELAY_BETWEEN_MESSAGES = 1500;
// ─────────────────────────────────────────────────────────────────────────────

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

module.exports = {
  data: new SlashCommandBuilder()
    .setName("enroll-ping")
    .setDescription(
      "Ping everyone in a channel (who isn't enrolled yet) to enroll",
    )
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
    .addChannelOption((option) =>
      option
        .setName("channel")
        .setDescription(
          "Channel whose members get pinged (defaults to this channel)",
        )
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(false),
    ),

  async execute(interaction) {
    await interaction.deferReply({ ephemeral: true });

    // Permission check — admin only (belt-and-suspenders with the command's
    // default member permissions, which a server admin could loosen).
    const member = await interaction.guild.members
      .fetch(interaction.user.id)
      .catch(() => null);

    if (!member || !member.permissions.has(PermissionFlagsBits.Administrator)) {
      return interaction.editReply({
        content: "You are not permitted to use this command.",
      });
    }

    const channel =
      interaction.options.getChannel("channel") || interaction.channel;

    if (!channel || channel.type !== ChannelType.GuildText) {
      return interaction.editReply({
        content: "Please pick a text channel.",
      });
    }

    try {
      // Populate the member cache so channel.members reflects everyone who can
      // view the channel (not just those already cached).
      await interaction.guild.members.fetch();

      // Members who can see the channel, minus bots and already-enrolled people.
      const targets = channel.members.filter(
        (m) => m.user.id == "592025951857147904", //!m.user.bot && !m.roles.cache.has(ENROLLED_ROLE_ID),
      );

      if (targets.size === 0) {
        return interaction.editReply({
          content: `No un-enrolled members to ping in <#${channel.id}>.`,
        });
      }

      const ids = [...targets.keys()];

      // Chunk the mentions across multiple messages.
      const chunks = [];
      for (let i = 0; i < ids.length; i += MENTIONS_PER_MESSAGE) {
        chunks.push(ids.slice(i, i + MENTIONS_PER_MESSAGE));
      }

      let sent = 0;
      for (let i = 0; i < chunks.length; i++) {
        const mentions = chunks[i].map((id) => `<@${id}>`).join(" ");

        await channel.send({
          content: `${ENROLL_MESSAGE}\n\n${mentions}`,
          // Only ping the listed users — never roles or @everyone.
          allowedMentions: { users: chunks[i] },
        });

        sent++;

        if (i < chunks.length - 1) {
          await delay(DELAY_BETWEEN_MESSAGES);
        }
      }

      return interaction.editReply({
        content: `Pinged ${ids.length} un-enrolled member(s) in <#${channel.id}> across ${sent} message(s).`,
      });
    } catch (error) {
      console.error("Error in enroll-ping command:", error);
      return interaction.editReply({
        content: `Failed to send enroll pings: ${error.message}`,
      });
    }
  },
};
