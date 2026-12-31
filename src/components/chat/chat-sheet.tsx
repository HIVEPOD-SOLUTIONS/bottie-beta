"use client";

import { useEffect, useRef, useState, useMemo, useCallback, type PointerEvent as ReactPointerEvent } from "react";
import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import { showRewardedAd, isCapacitorApp } from "@/hooks/use-admob";
import { usePrivy, useWallets } from "@privy-io/react-auth";
import { useWallets as useSolanaWallets } from "@privy-io/react-auth/solana";
import { useChatSheet } from "@/contexts/chat-context";
import { getUserFirstName, getTimeBasedGreeting } from "@/lib/user-display-name";
import { useDemoState } from "@/contexts/demo-state-context";
import { MessageBubble } from "./message-bubble";
import { ThinkingIndicator } from "./thinking-indicator";
import { ToolApprovalCard } from "./tool-approval-card";
import { ToolResultCard } from "./tool-result-card";
import { payEvmTransfer, pickPrivyWalletOrThrow, friendlyEvmError } from "@/lib/evm-pay";
import { startChainPurchase, payArcPurchase, retryPendingRouteReports, PURCHASE_CHAIN_UI } from "@/lib/chain-purchase-client";
import { CryptorefillsPaymentCard } from "./cryptorefills-payment-card";
import { StockTradeCard } from "./stock-trade-card";
import { GetEquityPaymentCard } from "./getequity-payment-card";
import { DomaPaymentCard } from "./doma-payment-card";
import { DomaListingCard } from "./doma-listing-card";
import { ArcSendCard } from "./arc-send-card";
import { ChainTopUpCard } from "./chain-topup-card";

function OpenFundWalletTrigger({ toolCallId }: { toolCallId: string }) {
  useEffect(() => {
    window.dispatchEvent(new CustomEvent("bluvfi:open-fund-wallet"));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toolCallId]);
  return null;
}

const BITREFILL_SMART_WALLET_TOKENS: Record<string, { contract: `0x${string}`; chainId: number }> = {
  usdc_base:     { contract: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", chainId: 8453  },
  usdt_base:     { contract: "0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2", chainId: 8453  },
  usdc_erc20:    { contract: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", chainId: 1     },
  usdt_erc20:    { contract: "0xdAC17F958D2ee523a2206206994597C13D831ec7", chainId: 1     },
  usdc_polygon:  { contract: "0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359", chainId: 137   },
  usdt_polygon:  { contract: "0xc2132D05D31c914a87C6611C10748AEb04B58e8F", chainId: 137   },
  usdc_arbitrum: { contract: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", chainId: 42161 },
  usdt_arbitrum: { contract: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", chainId: 42161 },
  usdc_optimism: { contract: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", chainId: 10    },
  usdt_optimism: { contract: "0x94b008aA00579c1307B0EF2c499aD98a8ce58e58", chainId: 10    },
  // BSC (usdt_bsc) is intentionally absent — Privy's paymaster has no BSC support.
  // usdt_bsc bypasses smart wallet entirely and goes straight to manual deposit address.
};

/** Human-readable network name for a Bitrefill payment method ID. */
function evmNetworkLabel(pm: string): string {
  const map: Record<string, string> = {
    usdc_base:     "Base",      usdt_base:     "Base",
    usdc_erc20:    "Ethereum",  usdt_erc20:    "Ethereum",
    usdc_polygon:  "Polygon",   usdt_polygon:  "Polygon",
    usdc_arbitrum: "Arbitrum",  usdt_arbitrum: "Arbitrum",
    usdc_optimism: "Optimism",  usdt_optimism: "Optimism",
    usdt_bsc:      "BSC (BEP-20)",
  };
  return map[pm] ?? pm;
}

function BitrefillPaymentCard({
  toolCallId,
  output,
  addToolResult,
}: {
  toolCallId: string;
  output: {
    invoiceId: string;
    paymentMethod: string;
    paymentAddress: string;
    paymentAmount: number | string;
    paymentCurrency: string;
    isTopup?: boolean;
    expiresInMinutes?: number;
    /** paymentMethod "arc" / "tempo" only: what to buy — the invoice is created when the user taps Pay. */
    arcCheckout?: { productId: string; packageId: string; recipientEmail?: string; recipientName?: string; sendTo?: string };
  };
  addToolResult: (args: { tool?: string; toolCallId: string; output: unknown }) => void;
}) {
  const { wallets } = useWallets();
  const { wallets: solanaWallets } = useSolanaWallets();
  // `sendTransaction(..., { sponsor: true })` triggers Privy's native gas
  // sponsorship (EIP-7702) on the user's existing embedded wallet — the
  // "Gas management" dashboard feature. Falls back to Layer 2 (user pays
  // native gas) and Layer 3 (ArcKit) if unavailable.
  const { user: privyUser, sendTransaction: privySendTransaction, getAccessToken } = usePrivy();
  const [state, setState] = useState<"idle" | "paying" | "done" | "error" | "manual">("idle");
  const [arcStage, setArcStage] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [manualAddress, setManualAddress] = useState<string | null>(null);
  const [manualCopied, setManualCopied] = useState(false);

  // Derive the payment method ID and human-readable currency label.
  // paymentCurrency is sometimes omitted by Bitrefill for EVM methods.
  const pm = (output.paymentMethod ?? "usdc_base") as string;
  const currencyLabel =
    output.paymentCurrency ||
    (pm.includes("usdt") ? "USDT" : "USDC");

  // Arc / Tempo (via bluvfi-xrpl / LI.FI): create the invoice + route now, sign
  // it with the Privy wallet, report the hash. See src/lib/chain-purchase.ts.
  const routeChain = pm === "tempo" ? "tempo" : "arc";
  const routeUi = PURCHASE_CHAIN_UI[routeChain];
  const isRoute = pm === "arc" || pm === "tempo";
  const payArc = async () => {
    if (!output.arcCheckout) throw new Error("Missing checkout details — ask me to start the purchase again.");
    const wallet = pickPrivyWalletOrThrow(wallets);
    const purchase = await startChainPurchase({ ...output.arcCheckout, chain: routeChain, refundAddress: wallet.address }, getAccessToken);
    try {
      await payArcPurchase({
        purchase,
        wallet,
        sendTransaction: privySendTransaction,
        getAccessToken,
        onStage: (s) => setArcStage(s === "approving" ? `Approving ${routeUi.symbol}…` : s === "paying" ? `Paying ${purchase.amount} ${routeUi.symbol}…` : "Confirming…"),
      });
    } catch (err) {
      throw new Error(friendlyEvmError(err, routeUi.label));
    }
    setState("done");
    addToolResult({
      tool: "buy_bitrefill_product",
      toolCallId,
      output: {
        paid: true,
        invoiceId: purchase.invoiceId,
        paidWith: `${purchase.amount} ${routeUi.symbol} on ${routeUi.label}`,
        isTopup: output.isTopup,
        tip: `Paid ${purchase.amount} ${routeUi.symbol} on ${routeUi.label} from the user's Bluvfi wallet (it is converted and delivered to Bitrefill, usually within a minute or two). Call poll_bitrefill_order(invoiceId="${purchase.invoiceId}", isTopup=${!!output.isTopup}) now and keep retrying every ~10 s until complete/failed/expired. If it fails, it is refunded to the user's Bluvfi wallet on ${routeUi.label}.`,
      },
    });
  };

  const handlePay = async () => {
    setState("paying");
    setErrMsg(null);
    try {
      // XRP payments are fulfilled by the XRPL swap wallet created by the
      // server. Nothing is signed in this browser: show the destination and
      // let the user send XRP from their XRPL wallet, then continue polling
      // the invoice once they confirm the send.
      if (isRoute) {
        await payArc();
        return;
      }
      if (pm === "xrp") {
        if (!output.paymentAddress) throw new Error("No XRP payment address returned");
        setManualAddress(output.paymentAddress);
        setState("manual");
        return;
      }
      const isSolana = pm.includes("solana");

      if (isSolana) {
        // Direct SPL token transfer — mirrors the EVM USDT direct-viem path.
        // Uses @solana/spl-token to find ATAs, run a pre-flight balance check,
        // and build the instruction. The Privy Solana wallet signs the tx bytes.
        const solWallet = solanaWallets[0];
        if (!solWallet) throw new Error("No Solana wallet connected");

        const { PublicKey, Transaction: SolTx, Connection: SolConnection } = await import("@solana/web3.js");
        const { getAssociatedTokenAddress, createTransferInstruction, getAccount, TOKEN_PROGRAM_ID } =
          await import("@solana/spl-token");

        const solRpc = `https://solana-mainnet.g.alchemy.com/v2/${process.env.NEXT_PUBLIC_ALCHEMY_API_KEY}`;
        const connection = new SolConnection(solRpc, "confirmed");

        // Resolve SPL mint — USDC or USDT on Solana mainnet
        const SOLANA_MINTS: Record<string, string> = {
          USDC: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
          USDT: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
        };
        const token          = pm.includes("usdt") ? "USDT" : "USDC";
        const mint           = new PublicKey(SOLANA_MINTS[token]);
        const senderPubkey   = new PublicKey(solWallet.address);
        const receiverPubkey = new PublicKey(output.paymentAddress);

        // Pre-flight: verify the sender has an ATA with sufficient balance
        const senderAta     = await getAssociatedTokenAddress(mint, senderPubkey);
        const senderAccount = await getAccount(connection, senderAta).catch(() => null);
        if (!senderAccount) {
          throw new Error(`Insufficient ${token} balance on Solana. Please add funds and try again.`);
        }
        const requiredMicro = BigInt(Math.round(Number(output.paymentAmount) * 1_000_000));
        if (senderAccount.amount < requiredMicro) {
          const bal = (Number(senderAccount.amount) / 1_000_000).toFixed(2);
          throw new Error(
            `Insufficient ${token} on Solana. You have $${bal} but need $${Number(output.paymentAmount).toFixed(2)}.`
          );
        }

        // Receiver ATA (Bitrefill maintains their token accounts — no creation needed)
        const receiverAta = await getAssociatedTokenAddress(mint, receiverPubkey);

        // Build, sign, and send
        const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash();
        const tx = new SolTx({ recentBlockhash: blockhash, feePayer: senderPubkey }).add(
          createTransferInstruction(senderAta, receiverAta, senderPubkey, requiredMicro, [], TOKEN_PROGRAM_ID),
        );
        const txBytes = Buffer.from(tx.serialize({ requireAllSignatures: false }));
        const { signedTransaction } = await solWallet.signTransaction({ transaction: txBytes });
        const txSig = await connection.sendRawTransaction(SolTx.from(signedTransaction).serialize(), {
          skipPreflight: false,
          preflightCommitment: "confirmed",
        });
        await connection.confirmTransaction({ signature: txSig, blockhash, lastValidBlockHeight }, "confirmed");
      } else {
        // ── EVM payment ───────────────────────────────────────────────────────
        // Shared 3-layer fallback (lib/evm-pay.ts): Privy gas sponsorship →
        // Privy wallet with the user's gas → Circle ArcKit. Stops if the user
        // rejects instead of re-prompting on the next layer.
        // BSC isn't covered by any layer: show the deposit address for a manual send.
        if (pm === "usdt_bsc") {
          const addr = output.paymentAddress;
          if (!addr) throw new Error("No deposit address returned for BSC USDT");
          setManualAddress(addr);
          setState("manual");
          addToolResult({
            tool: "buy_bitrefill_product",
            toolCallId,
            output: {
              paid: false,
              manualTransferRequired: true,
              depositAddress: addr,
              depositAmount: output.paymentAmount,
              currency: "USDT",
              network: "BSC (BEP-20)",
              invoiceId: output.invoiceId,
              tip: `BSC USDT requires manual transfer. The deposit address has been shown to the user. Ask them to send ${output.paymentAmount} USDT (BEP-20) to ${addr}, then call poll_bitrefill_order(invoiceId="${output.invoiceId}", isTopup=${!!output.isTopup}) every ~5 s until the status changes.`,
            },
          });
          return;
        }

        const token = BITREFILL_SMART_WALLET_TOKENS[pm];
        if (!token) throw new Error(`Paying with ${pm} isn't supported from the wallet.`);
        await payEvmTransfer({
          chainId: token.chainId,
          token: token.contract,
          symbol: pm.includes("usdt") ? "USDT" : "USDC",
          decimals: 6,
          recipient: output.paymentAddress as `0x${string}`,
          amount: String(output.paymentAmount),
          wallet: pickPrivyWalletOrThrow(wallets),
          sendTransaction: privySendTransaction,
          label: "chat/bitrefill",
        });
      }

      setState("done");
      addToolResult({
        tool: "buy_bitrefill_product",
        toolCallId,
        output: {
          paid: true,
          invoiceId: output.invoiceId,
          isTopup: output.isTopup,
          tip: `USDC payment confirmed on-chain. Call poll_bitrefill_order(invoiceId="${output.invoiceId}", isTopup=${!!output.isTopup}) NOW. Keep retrying every ~3 s (up to 20 times) until status is complete/failed/expired. Do not ask the user anything.`,
        },
      });
    } catch (err: unknown) {
      const msg = (err as Error)?.message ?? "Payment failed";

      // Normalise raw viem/EVM errors into user-friendly messages.
      const friendly = (() => {
        const m = msg.toLowerCase();
        if (m.includes("cancel") || m.includes("reject") || m.includes("denied"))
          return "Payment cancelled.";
        // Privy paymaster rejecting a token/chain that isn't configured.
        if (m.includes("not supported on") || m.includes("is not supported"))
          return "This payment method is temporarily unavailable. Please try again or use a different network.";
        // ArcKit validates the token contract (fetches decimals) via a public chain RPC
        // before sending. If that RPC is down or rate-limiting, this error surfaces.
        if (
          m.includes("validation failed for 'tokenaddress'") ||
          m.includes("failed to fetch decimals") ||
          (m.includes("http request failed") && (m.includes("arbitrum") || m.includes("polygon") || m.includes("optimism") || m.includes("ethereum")))
        ) {
          const network = (output.paymentMethod ?? "").includes("arbitrum") ? "Arbitrum"
            : (output.paymentMethod ?? "").includes("polygon") ? "Polygon"
            : (output.paymentMethod ?? "").includes("optimism") ? "Optimism"
            : (output.paymentMethod ?? "").includes("erc20") ? "Ethereum"
            : "this network";
          return `Network RPC error on ${network}. Please wait a moment and try again.`;
        }
        // Bitrefill server error — MCP transport wraps HTTP 5xx responses as
        // "Streamable HTTP error: Error POSTing to endpoint: <!doctype html>..."
        // (Cloudflare 502/503/504 pages, or Bitrefill's own 500 page).
        if (
          m.includes("streamable http error") ||
          m.includes("bad gateway") ||
          m.includes("<!doctype html") ||
          (m.includes("error posting to endpoint") && (m.includes("502") || m.includes("503") || m.includes("504") || m.includes("500")))
        ) return "Bitrefill is temporarily unavailable. Please try again in a few minutes.";
        // Bitrefill API rate limit — MCP transport wraps it as
        // "Streamable HTTP error: Error POSTing to endpoint: {status: rate_limit_reached}"
        if (m.includes("rate_limit") || m.includes("rate limit") || m.includes("request quota") || m.includes("quota"))
          return "Bitrefill rate limit reached. Please wait a moment and try again.";
        // USDT on Ethereum uses assert() for balance checks, which produces the
        // opaque InvalidFEOpcode / "invalid opcode: INVALID" revert instead of a
        // clear error. Catch it and surface a readable message.
        if (
          m.includes("invalidfeopcode") ||
          m.includes("invalid opcode") ||
          m.includes("fe opcode") ||
          (m.includes("simulation failed") && m.includes("ethereum"))
        ) {
          const token = (output.paymentMethod ?? "").includes("usdt") ? "USDT"
            : (output.paymentMethod ?? "").includes("usdc") ? "USDC" : "token";
          const network = (output.paymentMethod ?? "").includes("erc20") ? "Ethereum"
            : (output.paymentMethod ?? "").includes("polygon") ? "Polygon"
            : (output.paymentMethod ?? "").includes("arbitrum") ? "Arbitrum"
            : (output.paymentMethod ?? "").includes("optimism") ? "Optimism"
            : (output.paymentMethod ?? "").includes("base") ? "Base"
            : "this network";
          return `Insufficient ${token} balance on ${network}. Please add funds and try again.`;
        }
        // eth_estimateGas rejection: wallet has no native gas token (POL, ETH, etc.)
        if (
          m.includes("estimategas") ||
          m.includes("insufficient funds for gas") ||
          m.includes("insufficient funds for transfer") ||
          (m.includes("total cost") && m.includes("gas"))
        ) {
          const gasToken = (output.paymentMethod ?? "").includes("polygon") ? "POL"
            : (output.paymentMethod ?? "").includes("solana") ? "SOL"
            : "ETH";
          const network = (output.paymentMethod ?? "").includes("polygon") ? "Polygon"
            : (output.paymentMethod ?? "").includes("arbitrum") ? "Arbitrum"
            : (output.paymentMethod ?? "").includes("optimism") ? "Optimism"
            : (output.paymentMethod ?? "").includes("erc20") ? "Ethereum"
            : "this network";
          const stableToken = (output.paymentMethod ?? "").includes("usdt") ? "USDT" : "USDC";
          return `You need ${gasToken} for gas fees and ${stableToken} to send on ${network}. Please add both to your wallet and try again.`;
        }
        // Pass through pre-flight Solana SPL errors — they're already user-friendly
        // (e.g. "Insufficient USDC on Solana. You have $0.50 but need $1.00.")
        if ((m.includes("insufficient") || m.includes("not enough")) && m.includes("solana"))
          return msg;
        // Insufficient funds reported by wallet/RPC
        if (m.includes("insufficient") || m.includes("insufficient funds") || m.includes("not enough"))
          return "Insufficient balance. Please add funds and try again.";
        // ArcKit / Circle returns INTERNAL_ERROR for Solana payments when the wallet
        // has insufficient token balance. "Sender token account not found" means the
        // wallet has never received USDC/USDT on Solana (ATA doesn't exist yet — zero balance).
        if (
          m.includes("internal_error") ||
          m.includes("failed to process purchase") ||
          m.includes("token account not found") ||
          m.includes("sender token account")
        ) {
          const token = (output.paymentMethod ?? "").includes("usdt") ? "USDT" : "USDC";
          const network = (output.paymentMethod ?? "").includes("solana") ? "Solana" : "this network";
          return `Insufficient ${token} balance on ${network}. Please add funds and try again.`;
        }
        return msg;
      })();

      setErrMsg(friendly);
      setState("error");
      addToolResult({
        tool: "buy_bitrefill_product",
        toolCallId,
        output: { paid: false, error: friendly, invoiceId: output.invoiceId },
      });
    }
  };

  const handleCancel = () => {
    addToolResult({
      tool: "buy_bitrefill_product",
      toolCallId,
      output: { paid: false, error: "Cancelled by user", invoiceId: output.invoiceId },
    });
  };

  if (state === "manual" && manualAddress) {
    if (pm === "xrp") {
      return (
        <div className="my-2 rounded-xl border border-[#8FAE82]/30 bg-[#8FAE82]/[0.08] px-4 py-3 space-y-3">
          <p className="text-xs font-semibold text-[#AFC69F]">◎ Send XRP to pay</p>
          <p className="text-xs text-[#A7A79A]">
            Send exactly <span className="font-mono font-semibold text-[#F2F0E8]">{output.paymentAmount} XRP</span> to this XRPL address.
            The amount includes the address activation reserve.
          </p>
          <div className="rounded-lg bg-[#141513] px-3 py-2 flex items-center justify-between gap-2">
            <span className="font-mono text-[11px] text-[#F2F0E8] break-all">{manualAddress}</span>
            <button onClick={() => { navigator.clipboard.writeText(manualAddress).then(() => { setManualCopied(true); setTimeout(() => setManualCopied(false), 2000); }); }} className="shrink-0 rounded-lg border border-[#2A2B27] px-2 py-1 text-[10px] text-[#A7A79A] hover:bg-white/[0.06] transition-colors">{manualCopied ? "Copied ✓" : "Copy"}</button>
          </div>
          <p className="text-[10px] text-[#A7A79A]">Only send XRP on the XRP Ledger. Once sent, tap below so Bluvfi can confirm delivery.</p>
          <button onClick={() => { setState("done"); addToolResult({ tool: "buy_bitrefill_product", toolCallId, output: { paid: true, invoiceId: output.invoiceId, tip: `XRP sent — call poll_bitrefill_order(invoiceId="${output.invoiceId}") now and keep polling until complete.` } }); }} className="w-full rounded-xl bg-[#8FAE82] py-2.5 text-xs font-semibold text-[#141513]">I’ve sent the XRP</button>
        </div>
      );
    }
    const network = evmNetworkLabel(pm);
    const tokenLabel = pm.includes("usdt") ? "USDT" : "USDC";
    return (
      <div className="my-2 rounded-xl border border-yellow-700/30 bg-yellow-900/10 px-4 py-3 space-y-2">
        <p className="text-xs font-semibold text-yellow-300">
          🟡 Send manually — {network} {tokenLabel}
        </p>
        <p className="text-xs text-[#A7A79A]">
          Gasless payment is temporarily unavailable. Send exactly{" "}
          <span className="font-mono font-semibold text-[#F2F0E8]">
            {output.paymentAmount} {tokenLabel}
          </span>{" "}
          to the address below using the <span className="text-[#F2F0E8]">{network}</span> network.
        </p>
        <div className="rounded-lg bg-[#141513] px-3 py-2 flex items-center justify-between gap-2">
          <span className="font-mono text-[11px] text-[#F2F0E8] break-all">{manualAddress}</span>
          <button
            onClick={() => {
              navigator.clipboard.writeText(manualAddress).then(() => {
                setManualCopied(true);
                setTimeout(() => setManualCopied(false), 2000);
              });
            }}
            className="shrink-0 rounded-lg border border-[#2A2B27] px-2 py-1 text-[10px] text-[#A7A79A] hover:bg-white/[0.06] transition-colors"
          >
            {manualCopied ? "Copied ✓" : "Copy"}
          </button>
        </div>
        <p className="text-[10px] text-[#A7A79A]">
          ⚠ Only send on {network} — sending on another network will result in loss of funds.
        </p>
      </div>
    );
  }

  if (state === "done") {
    return (
      <div className="my-2 rounded-xl border border-green-700/30 bg-green-900/10 px-4 py-2">
        <p className="text-xs text-green-400">✓ Payment sent — confirming with Bitrefill…</p>
      </div>
    );
  }

  return (
    <div className="my-2 rounded-xl border border-[#2A2B27] bg-[#1B1C19] px-4 py-3 space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-xs font-semibold text-[#F2F0E8]">Confirm Payment</p>
        {output.expiresInMinutes && (
          <span className="text-[10px] text-[#A7A79A]">Expires in {output.expiresInMinutes}m</span>
        )}
      </div>
      <div className="rounded-lg bg-[#141513] px-3 py-2 flex items-center justify-between">
        <span className="text-xs text-[#A7A79A]">{isRoute ? "Pay with" : "Amount"}</span>
        <span className="font-mono text-sm font-bold text-[#F2F0E8]">
          {isRoute ? `${routeUi.symbol} on ${routeUi.label}` : `${output.paymentAmount} ${currencyLabel}`}
        </span>
      </div>
      {isRoute && (
        <p className="text-[10px] text-[#A7A79A]">
          {arcStage ?? `Priced live when you tap Pay (a little above the item price to cover conversion). ${pm === "tempo" ? "Keep a little stablecoin on Tempo for its network fee." : "USDC also covers Arc's network fee."}`}
        </p>
      )}
      {errMsg && <p className="text-xs text-red-400">{errMsg}</p>}
      <div className="flex gap-2">
        <button
          onClick={handleCancel}
          disabled={state === "paying"}
          className="flex-1 rounded-xl border border-[#2A2B27] py-2.5 text-xs font-medium text-[#A7A79A] hover:bg-white/[0.04] transition-colors"
        >
          Cancel
        </button>
        <button
          onClick={handlePay}
          disabled={state === "paying"}
          className="flex-1 rounded-xl bg-[#8FAE82] py-2.5 text-xs font-semibold text-[#141513] disabled:opacity-50 transition-opacity"
        >
          {state === "paying" ? (arcStage ?? "Sending…") : isRoute ? `Pay with ${routeUi.symbol} on ${routeUi.label}` : `Pay ${output.paymentAmount} ${currencyLabel}`}
        </button>
      </div>
    </div>
  );
}

interface ChatSheetProps {
  visible: boolean;
}

export function ChatSheet({ visible }: ChatSheetProps) {
  const {
    close,
    prefill,
    clearPrefill,
    dashboardData,
    registerSendMessage,
    setIsStreaming: setCtxStreaming,
    setChatInput,
  } = useChatSheet();
  const { user, getAccessToken } = usePrivy();
  // Any Arc/Tempo payment hash this browser signed but couldn't hand to the server.
  useEffect(() => {
    if (user) void retryPendingRouteReports(getAccessToken);
  }, [user, getAccessToken]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const userScrolledRef = useRef(false);

  // Drag-to-dismiss on the handle bar. The bar was previously decorative
  // only (a static div styled to look like a native bottom-sheet grabber,
  // with no gesture behind it) — real drag behavior wired up here.
  // dragY tracks the live pointer offset in px while actively dragging (0
  // otherwise); it's applied as an inline transform that overrides the
  // panel's normal Tailwind transition classes so the sheet tracks the
  // finger 1:1, with that inline override removed on release so the
  // existing transition takes over for the snap-back/close animation.
  const [dragY, setDragY] = useState(0);
  const draggingRef = useRef(false);
  const dragStartYRef = useRef(0);
  const DISMISS_THRESHOLD_PX = 100;

  const handlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    draggingRef.current = true;
    dragStartYRef.current = e.clientY;
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const handlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    // Only allow dragging downward — clamp negative (upward) deltas to 0
    // rather than letting the sheet drag past its fully-open position.
    const delta = Math.max(0, e.clientY - dragStartYRef.current);
    setDragY(delta);
  };
  const handlePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    e.currentTarget.releasePointerCapture(e.pointerId);
    const shouldDismiss = dragY > DISMISS_THRESHOLD_PX;
    setDragY(0);
    if (shouldDismiss) close();
  };

  const name = getUserFirstName(user);
  const greeting = getTimeBasedGreeting();

  const { paidBillIds } = useDemoState();

  const [appVersion, setAppVersion] = useState<string | undefined>();
  useEffect(() => {
    // Dynamic import, guarded — @capacitor/app pulls in @capacitor/core, whose
    // web runtime sets `window.Capacitor` as a side effect of merely loading,
    // in ANY browser, not just the native app. A static top-level import here
    // once caused the plain web build to misdetect itself as the Capacitor
    // app (see isCapacitorApp in use-admob.ts) and show the mobile onboarding
    // screen on the website. Every other Capacitor plugin use in this
    // codebase follows this same lazy, guarded pattern for that reason.
    if (!isCapacitorApp()) return;
    import("@capacitor/app").then(({ App }) => {
      App.getInfo().then(info => {
        setAppVersion(`${info.version} (${info.build})`);
      }).catch(() => {});
    }).catch(() => {});
  }, []);

  const accounts = (user?.linkedAccounts as any[]) ?? [];
  const walletAddress = user?.smartWallet?.address ?? user?.wallet?.address;
  const solanaWallet = accounts.find((a: any) => a.type === "wallet" && a.chainType === "solana" && a.walletClientType === "privy");
  const solanaAddress = solanaWallet?.address as string | undefined;

  // Balance values come from dashboardData (registered by page.tsx via registerDashboardData).
  // This keeps the agent in sync with exactly what the dashboard displays — no separate fetch.
  const evmUsdc = dashboardData?.evmUsdc;
  const evmUsdt = dashboardData?.evmUsdt;
  const solUsdc = dashboardData?.solUsdc;
  const solUsdt = dashboardData?.solUsdt;
  // XRP balance hint — used as fallback in the chat API when bluvfi-xrpl is temporarily unavailable.
  const xrpBalanceClient = dashboardData?.xrpBalance;

  const bodyRef = useRef<Record<string, unknown>>({});
  bodyRef.current = {
    walletAddress,
    solanaAddress,
    userName: name,
    evmUsdc,
    evmUsdt,
    solUsdc,
    solUsdt,
    xrpBalanceClient,
    paidBillIds,
    totalBillsDueUsd: dashboardData?.totalBillsDueUsd,
    portfolioValueUsd: dashboardData?.portfolioValueUsd,
    billCount: dashboardData?.billCount,
    appVersion,
  };

  const getAccessTokenRef = useRef(getAccessToken);
  getAccessTokenRef.current = getAccessToken;

  const [dailyLimitHit, setDailyLimitHit] = useState(false);
  const [rewardedAdBusy, setRewardedAdBusy] = useState(false);

  const transport = useMemo(() => {
    const liveBody: Record<string, unknown> = {};
    for (const key of [
      "walletAddress", "solanaAddress", "userName",
      "evmUsdc", "evmUsdt", "solUsdc", "solUsdt", "paidBillIds",
      "totalBillsDueUsd", "portfolioValueUsd", "billCount", "appVersion",
    ]) {
      Object.defineProperty(liveBody, key, {
        get: () => bodyRef.current[key],
        enumerable: true,
      });
    }
    return new DefaultChatTransport({
      api: "/api/chat",
      body: liveBody,
      headers: async (): Promise<Record<string, string>> => {
        const token = await getAccessTokenRef.current();
        return token ? { Authorization: `Bearer ${token}` } : {};
      },
      fetch: async (url, init) => {
        const res = await globalThis.fetch(url, init);
        if (res.status === 429) {
          const cloned = res.clone();
          cloned.json().then((data) => {
            const msg: string = data?.error ?? "";
            if (msg.includes("daily")) setDailyLimitHit(true);
          }).catch(() => {});
        }
        return res;
      },
    });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const { messages, sendMessage, addToolResult, status } = useChat({
    transport,
  });

  const isBusy = status === "submitted" || status === "streaming";
  const isStreaming = status === "streaming";

  useEffect(() => {
    setCtxStreaming(isBusy);
  }, [isBusy, setCtxStreaming]);

  // Register send for external input bar
  const handleSend = useCallback(
    (text: string) => {
      if (!text.trim() || isBusy) return;
      userScrolledRef.current = false;
      sendMessage({ text });
      setChatInput("");
      requestAnimationFrame(() => {
        scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
      });
    },
    [isBusy, sendMessage, setChatInput],
  );

  useEffect(() => {
    registerSendMessage(handleSend);
  }, [handleSend, registerSendMessage]);

  useEffect(() => {
    if (prefill) {
      setChatInput(prefill);
      clearPrefill();
    }
  }, [prefill, clearPrefill, setChatInput]);

  // Detect manual scroll-up to stop auto-following
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      const isNearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      // If user scrolled away from bottom, stop auto-following
      if (!isNearBottom && isBusy) {
        userScrolledRef.current = true;
      }
      // If user scrolls back to bottom, resume auto-following
      if (isNearBottom) {
        userScrolledRef.current = false;
      }
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [isBusy]);

  // Auto-scroll to bottom when messages change or streaming ends (unless user scrolled up).
  // setTimeout lets the DOM paint the new content (e.g. Confirm card) before measuring scrollHeight.
  useEffect(() => {
    if (!scrollRef.current || !visible) return;
    if (userScrolledRef.current) return;
    const el = scrollRef.current;
    const id = setTimeout(() => {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    }, 60);
    return () => clearTimeout(id);
  }, [messages, status, visible]);

  return (
    <>
      {/* Backdrop */}
      {visible && (
        <div
          className="fixed inset-0 z-40 bg-ink/10 transition-opacity duration-300"
          onClick={close}
        />
      )}

      {/* Panel */}
      <div
        className={`fixed inset-x-0 bottom-0 z-40 mx-auto flex h-[85dvh] max-w-lg flex-col rounded-t-2xl border-t border-border bg-cream lg:max-w-xl ${
          draggingRef.current ? "" : "transition-transform duration-300 ease-[cubic-bezier(0.16,1,0.3,1)]"
        } ${visible ? "translate-y-0" : "translate-y-full"}`}
        style={dragY > 0 ? { transform: `translateY(${dragY}px)` } : undefined}
      >
        {/* Bluvfi logo, tappable to close */}
        <div className="flex-none px-5 pt-3 pb-2">
          {/* Drag-to-dismiss handle — the visible bar is small, but the
              touch target extends into the padding around it so it's
              actually grabbable on a phone screen. touch-none stops the
              browser's own scroll/pull-to-refresh gesture from competing
              with the drag. */}
          <div
            className="-mx-5 -mt-3 flex touch-none justify-center px-5 pt-3 pb-2"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
          >
            <div className="h-1 w-10 rounded-full bg-border" />
          </div>
          <div className="flex justify-center">
            <button
              onClick={close}
              className="transition-opacity hover:opacity-60"
            >
              <div className="relative">
                <img src="/bluvfi-christmas.png" alt="Bluvfi" className="h-8 w-8 rounded-full object-cover" />
              </div>
            </button>
          </div>
        </div>

        {/* Messages */}
        <div ref={scrollRef} className="flex-1 overflow-y-auto px-5 pt-4 pb-[calc(5rem+max(env(safe-area-inset-bottom),0px))]">
          <div className="space-y-4">
            {/* Welcome message — shown when chat is empty */}
            {messages.length === 0 && (
              <div className="py-6">
                <p className="text-[1.4rem] font-bold leading-snug text-ink" style={{ fontFamily: "var(--font-sora)" }}>
                  {greeting}{name ? `, ${name}` : ""}. 👋
                </p>
                <p className="mt-3 text-[1rem] leading-relaxed text-ink/60" style={{ fontFamily: "var(--font-manrope)" }}>
                  I&rsquo;m Bluvfi, your financial assistant. Ask me to pay your bills, invest in stocks, or check your portfolio.
                </p>
              </div>
            )}
            {messages.map((message) => {
              const hasText = message.parts.some(
                (p) => p.type === "text" && p.text.trim(),
              );
              const hasVisibleToolPart = message.parts.some((p) => {
                if (!p.type.startsWith("tool-") || !("toolCallId" in p)) return false;
                const tp = p as { type: string; state: string; output?: unknown };
                const tn = tp.type.slice(5);
                if (tn === "open_fund_wallet") return false;
                if (["deposit", "withdraw", "swap_and_deposit", "swap"].includes(tn)) return true;
                return tp.state === "output-available" && !!tp.output;
              });

              return (
                <div key={message.id} data-role={message.role}>
                  {message.parts.map((part, i) => {
                    if (part.type === "text") {
                      return (
                        <MessageBubble key={i} role={message.role} text={part.text} />
                      );
                    }
                    if (part.type === "reasoning") return null;
                    if (part.type.startsWith("tool-") && "toolCallId" in part) {
                      const tp = part as {
                        type: string;
                        toolCallId: string;
                        state: string;
                        input?: unknown;
                        output?: unknown;
                      };
                      const toolName = tp.type.slice(5);

                      if (toolName === "open_fund_wallet" && tp.state === "output-available") {
                        return <OpenFundWalletTrigger key={tp.toolCallId} toolCallId={tp.toolCallId} />;
                      }

                      if (["deposit", "withdraw", "swap_and_deposit", "swap"].includes(toolName)) {
                        return (
                          <ToolApprovalCard
                            key={tp.toolCallId}
                            toolName={toolName as "deposit" | "withdraw" | "swap" | "swap_and_deposit"}
                            toolCallId={tp.toolCallId}
                            args={(tp.input as Record<string, string>) || {}}
                            state={tp.state}
                            result={tp.output}
                            addToolResult={addToolResult as any}
                            dashboardData={dashboardData}
                          />
                        );
                      }







                      // Bitrefill payment — show a "Confirm Payment" card that sends USDC client-side
                      if (
                        tp.state === "output-available" &&
                        tp.output &&
                        (tp.output as any)?.pendingBitrefillPayment === true &&
                        !(tp.output as any)?.isAddressBased
                      ) {
                        return (
                          <BitrefillPaymentCard
                            key={tp.toolCallId}
                            toolCallId={tp.toolCallId}
                            output={tp.output as any}
                            addToolResult={addToolResult as any}
                          />
                        );
                      }

                      // Cryptorefills payment — the card runs the whole x402 checkout itself
                      if (
                        tp.state === "output-available" &&
                        (tp.output as any)?.pendingCryptorefillsPayment === true
                      ) {
                        return (
                          <CryptorefillsPaymentCard
                            key={tp.toolCallId}
                            toolCallId={tp.toolCallId}
                            output={tp.output as any}
                            addToolResult={addToolResult as any}
                          />
                        );
                      }

                      // GetEquity — card link or bank-transfer details for fund / fund-and-invest
                      if (tp.state === "output-available" && (tp.output as any)?.getEquityPayment === true) {
                        return <GetEquityPaymentCard key={tp.toolCallId} output={tp.output as any} />;
                      }

                      // Doma — pays a domain order's voucher on the Doma chain from the user's wallet
                      if (tp.state === "output-available" && (tp.output as any)?.domaPayment === true) {
                        return (
                          <DomaPaymentCard
                            key={tp.toolCallId}
                            toolCallId={tp.toolCallId}
                            output={tp.output as any}
                            addToolResult={addToolResult as any}
                          />
                        );
                      }

                      // Top up the Base wallet from Arc / Tempo / Robinhood / XRP / Zcash / Hyperliquid
                      if (tp.state === "output-available" && (tp.output as any)?.chainTopUp === true) {
                        return (
                          <ChainTopUpCard
                            key={tp.toolCallId}
                            toolCallId={tp.toolCallId}
                            output={tp.output as any}
                            addToolResult={addToolResult as any}
                          />
                        );
                      }

                      // Arc — sends USDC on Arc from the user's wallet after they confirm
                      if (tp.state === "output-available" && (tp.output as any)?.arcSend === true) {
                        return (
                          <ArcSendCard
                            key={tp.toolCallId}
                            toolCallId={tp.toolCallId}
                            output={tp.output as any}
                            addToolResult={addToolResult as any}
                          />
                        );
                      }

                      // Doma marketplace — buys a listed domain (Seaport fill) from the user's wallet
                      if (tp.state === "output-available" && (tp.output as any)?.domaListingBuy === true) {
                        return (
                          <DomaListingCard
                            key={tp.toolCallId}
                            toolCallId={tp.toolCallId}
                            output={tp.output as any}
                            addToolResult={addToolResult as any}
                          />
                        );
                      }

                      // Backpack stock trade — confirm card that pays and places the order
                      if (
                        tp.state === "output-available" &&
                        (tp.output as any)?.pendingStockTrade === true
                      ) {
                        return (
                          <StockTradeCard
                            key={tp.toolCallId}
                            toolCallId={tp.toolCallId}
                            output={tp.output as any}
                            addToolResult={addToolResult as any}
                          />
                        );
                      }

                      if (tp.state === "output-available" && tp.output) {
                        return (
                          <ToolResultCard key={tp.toolCallId} toolName={toolName} result={tp.output} />
                        );
                      }

                      return null;
                    }
                    return null;
                  })}
                  {message.role === "assistant" && !hasText && isBusy && (
                    <ThinkingIndicator />
                  )}
                  {message.role === "assistant" && !hasText && !hasVisibleToolPart && !isBusy && (
                    <MessageBubble role="assistant" text="Let me try that again — could you rephrase?" />
                  )}
                </div>
              );
            })}
            {/* Thinking indicator for submitted phase (before assistant message exists) */}
            {status === "submitted" && (
              <div data-role="assistant">
                <ThinkingIndicator />
              </div>
            )}
            {/* Daily limit — offer rewarded ad for +50 bonus messages (Capacitor/Android only) */}
            {dailyLimitHit && isCapacitorApp() && (
              <div
                data-role="assistant"
                className="rounded-2xl border border-border bg-card p-4 space-y-3"
              >
                <div className="flex items-center gap-2">
                  <span className="text-lg">📺</span>
                  <div>
                    <p className="font-medium text-ink text-sm">Daily limit reached</p>
                    <p className="text-xs text-ink/50">Watch a short ad to unlock 5 more messages</p>
                  </div>
                </div>
                <button
                  disabled={rewardedAdBusy}
                  onClick={async () => {
                    setRewardedAdBusy(true);
                    await showRewardedAd(async (amount) => {
                      try {
                        const token = await getAccessToken();
                        const headers: Record<string, string> = { "Content-Type": "application/json" };
                        if (token) headers["Authorization"] = `Bearer ${token}`;
                        // With server-side verification on, the server answers 202 until Google's callback has
                        // confirmed the ad (a few seconds), so poll; otherwise it grants straight away.
                        for (let attempt = 0; attempt < 10; attempt++) {
                          const res = await fetch("/api/chat/bonus", {
                            method: "POST",
                            headers,
                            body: JSON.stringify({ amount }),
                          });
                          if (res.status === 202) {
                            await new Promise((r) => setTimeout(r, 2000));
                            continue;
                          }
                          // Only lift the limit when messages were actually granted.
                          if (res.ok) setDailyLimitHit(false);
                          break;
                        }
                      } catch { /* ignore — user can retry */ }
                    }, user?.id ? { userId: user.id } : undefined);
                    setRewardedAdBusy(false);
                  }}
                  className="w-full rounded-xl py-2.5 text-sm font-semibold text-cream transition-opacity disabled:opacity-50"
                  style={{ background: "var(--color-sage)" }}
                >
                  {rewardedAdBusy ? "Loading ad…" : "Watch Ad — Get 5 Messages"}
                </button>
              </div>
            )}
            {/* Web: daily limit hit — show plain message (no ad offer on web) */}
            {dailyLimitHit && !isCapacitorApp() && (
              <div data-role="assistant">
                <MessageBubble role="assistant" text="You've reached your daily message limit (200). Your quota resets at midnight UTC." />
              </div>
            )}
            {/* Error fallback when request fails without creating assistant message */}
            {!dailyLimitHit && status !== "submitted" && status !== "streaming" && messages.length > 0 && messages[messages.length - 1].role === "user" && (
              <div data-role="assistant">
                <MessageBubble role="assistant" text="Something went wrong — please try again." />
              </div>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
