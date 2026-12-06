import { Component, type ErrorInfo, type ReactNode } from "react";
import { CONTRACTS, hashscanContractUrl, sepoliaEtherscanAddressUrl } from "../constants";

interface Props {
  children: ReactNode;
}

interface State {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends Component<Props, State> {
  public override state: State = { hasError: false, message: "" };

  public static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      message: error?.message || "Unexpected rendering error.",
    };
  }

  public override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Error details rendered cleanly in fallback UI without polluting console with secrets
  }

  public override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div className="bg-grid-subtle flex min-h-dvh items-center justify-center px-4 py-8 text-slate-100">
        <div
          role="alert"
          className="card-surface w-full max-w-lg rounded-xl p-6 text-center"
        >
          <h1 className="text-base font-bold text-white">FeePass Ultra — Recovery View</h1>
          <p className="mt-2 text-xs text-slate-300">
            The cockpit hit an unexpected UI error. All on-chain contracts on Sepolia and Hedera
            Testnet remain unaffected.
          </p>
          <p className="mt-2 rounded border border-rose-500/40 bg-rose-500/10 px-3 py-1.5 font-mono text-[11px] text-rose-200">
            {this.state.message}
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="rounded-lg bg-emerald-500 px-4 py-2 text-xs font-bold text-slate-950 hover:bg-emerald-400 cursor-pointer"
            >
              Reload Cockpit
            </button>
            <a
              href={sepoliaEtherscanAddressUrl(CONTRACTS.sepoliaHook)}
              target="_blank"
              rel="noreferrer"
              className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-200 hover:border-slate-500"
            >
              Sepolia Hook ↗
            </a>
            <a
              href={hashscanContractUrl(CONTRACTS.hederaHonestyVault)}
              target="_blank"
              rel="noreferrer"
              className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-200 hover:border-slate-500"
            >
              Hedera Vault ↗
            </a>
          </div>
        </div>
      </div>
    );
  }
}
