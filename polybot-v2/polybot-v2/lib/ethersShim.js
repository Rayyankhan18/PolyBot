// lib/ethersShim.js — Ethers v6 → v5 compatibility shim for @polymarket/clob-client
// The CLOB client expects ethers v5 signer with _signTypedData,
// but ethers v6 renamed it to signTypedData (no underscore).
import { Wallet } from "ethers";

export function createCompatibleSigner(privateKey) {
  const pk = privateKey.startsWith("0x") ? privateKey : `0x${privateKey}`;
  const signer = new Wallet(pk);

  // Patch v6 signer to be v5-compatible for @polymarket/clob-client
  if (!signer._signTypedData && signer.signTypedData) {
    signer._signTypedData = signer.signTypedData.bind(signer);
  }

  return signer;
}
