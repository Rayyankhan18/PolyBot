// scripts/setup.js — Run once to generate CLOB API keys
import "dotenv/config";
import { createCompatibleSigner } from "../lib/ethersShim.js";
import { ClobClient } from "@polymarket/clob-client";

async function setup() {
  console.log("\n══════════════════════════════════════");
  console.log("  PolyBot 5M — First-Time Setup");
  console.log("══════════════════════════════════════\n");

  const { PRIVATE_KEY, FUNDER_ADDRESS, SIGNATURE_TYPE } = process.env;

  if (!PRIVATE_KEY || PRIVATE_KEY === "your_private_key_without_0x") {
    console.error("❌ Set PRIVATE_KEY in .env first");
    console.log("   → polymarket.com → Settings → Export Private Key");
    process.exit(1);
  }
  if (!FUNDER_ADDRESS || FUNDER_ADDRESS.startsWith("0xYour")) {
    console.error("❌ Set FUNDER_ADDRESS in .env first");
    console.log("   → Your Polymarket wallet address from your profile");
    process.exit(1);
  }

  try {
    const signer = createCompatibleSigner(PRIVATE_KEY);
    const sigType = parseInt(SIGNATURE_TYPE || "1");

    console.log(`Wallet: ${signer.address}`);
    console.log(`Funder: ${FUNDER_ADDRESS}`);
    console.log(`Sig type: ${sigType} (${sigType === 1 ? "email/Magic" : "MetaMask"})`);
    console.log("\nConnecting to Polymarket CLOB...\n");

    const client = new ClobClient(
      "https://clob.polymarket.com", 137, signer,
      undefined, sigType, FUNDER_ADDRESS
    );
    const creds = await client.createOrDeriveApiKey();

    console.log("✅ Keys generated! Add these to your .env:\n");
    console.log("─────────────────────────────────────────");
    console.log(`CLOB_API_KEY=${creds.key}`);
    console.log(`CLOB_SECRET=${creds.secret}`);
    console.log(`CLOB_PASSPHRASE=${creds.passphrase}`);
    console.log("─────────────────────────────────────────");
    console.log("\nThen run: npm start\n");
  } catch (e) {
    console.error("❌ Failed:", e.message);
    console.log("\nFixes:");
    console.log("  • PRIVATE_KEY correct? (no 0x)");
    console.log("  • FUNDER_ADDRESS matches your Polymarket account?");
    console.log("  • Do you have POL on Polygon for gas (~$1 worth)?");
  }
}
setup();
