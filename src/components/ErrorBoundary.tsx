import React from 'react';
import { RefreshCw } from 'lucide-react';

interface ErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { hasError: false, errorMessage: '' };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || String(error || 'Неизвестная ошибка интерфейса'),
    };
  }

  componentDidCatch(error: Error): void {
    console.error('[ACC ErrorBoundary]', error);
  }

  render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div className="h-screen w-screen flex items-center justify-center bg-[#F7F7F5] dark:bg-[#191817] p-6 text-[#1F1F1E] dark:text-[#ECEBE4]">
        <div className="w-full max-w-md rounded-2xl border border-[#EAEAE6] dark:border-[#343330] bg-white dark:bg-[#1F1E1D] p-6 shadow-xl space-y-4">
          <div className="space-y-1">
            <h1 className="text-[15px] font-semibold">Произошёл сбой интерфейса</h1>
            <p className="text-xs text-[#7A7974] leading-relaxed">
              Ваши миссии и запущенные агенты в фоне не потеряны. Перезагрузите окно, чтобы продолжить.
            </p>
          </div>
          <div className="rounded-lg bg-[#F7F7F5] dark:bg-[#262523] border border-[#EAEAE6] dark:border-[#343330] px-3 py-2 font-code text-[11px] text-[#B84A39] dark:text-[#E28F72] break-words max-h-28 overflow-y-auto">
            {this.state.errorMessage}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, errorMessage: '' })}
              className="px-3 py-1.5 rounded-lg bg-[#F2F1ED] hover:bg-[#E6E5DF] dark:bg-[#2E2D2A] dark:hover:bg-[#3A3935] text-xs font-medium cursor-pointer"
            >
              Попробовать восстановить
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#1F1F1E] hover:bg-[#3A3A37] dark:bg-[#ECEBE4] dark:hover:bg-white text-white dark:text-[#1F1F1E] text-xs font-medium cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Перезагрузить</span>
            </button>
          </div>
        </div>
      </div>
    );
  }
}
