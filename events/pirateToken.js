const { Events } = require("discord.js");
const { changePlayerBalance } = require("../utils/balanceManager");

// Tiers are checked rarest first, using one roll per message so only one prize can hit.
// chance is a percentage.
const TIERS = [
  { chance: 0.001, coins: 100_000_000 },
  { chance: 0.01, coins: 100_000 },
  { chance: 0.5, coins: 10_000 },
  { chance: 5, coins: 100 },
  { chance: 50, coins: 1 },
];

const ANNOUNCE_AT = 10_000;
const COOLDOWN_MS = 60_000;
const lastSpin = new Map(); // userId -> timestamp

function spin() {
  const roll = Math.random() * 100; // 0-100
  let threshold = 0;
  for (const tier of TIERS) {
    threshold += tier.chance;
    if (roll < threshold) return tier.coins;
  }
  return 0;
}

module.exports = {
  name: Events.MessageCreate,
  async execute(message) {
    if (message.author.bot || !message.guild) return;

    const now = Date.now();
    const last = lastSpin.get(message.author.id) ?? 0;
    if (now - last < COOLDOWN_MS) return;
    lastSpin.set(message.author.id, now);

    const won = spin();
    if (won === 0) return;

    changePlayerBalance(message.author.id, won);

    if (won >= ANNOUNCE_AT) {
      await message.channel.send(
        `🎉 <@${message.author.id}> just won **${won.toLocaleString()} NL Coin**!`,
      );
    }
  },
};
