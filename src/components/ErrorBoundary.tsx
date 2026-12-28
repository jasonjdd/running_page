import { Component, type ErrorInfo, type ReactNode } from 'react';
import {
  forceReloadBypassingCache,
  isChunkLoadError,
  reloadOnceForChunkError,
} from '../utils/chunkRecovery';

interface Props {
  children: ReactNode;
}
interface State {
  hasError: boolean;
  message: string;
  recovering: boolean;
}

/**
 * Catches render-time errors thrown by descendants (e.g. the Suspense data
 * source throwing a fetch error instead of a promise) so a failed
 * activities.json load degrades gracefully instead of blanking the page.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { hasError: false, message: '', recovering: false };

  static getDerivedStateFromError(error: unknown): State {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
      recovering: isChunkLoadError(error),
    };
  }

  componentDidCatch(error: unknown, _info: ErrorInfo) {
    console.error('ErrorBoundary caught:', error);
    if (isChunkLoadError(error) && !reloadOnceForChunkError()) {
      this.setState({ recovering: false });
    }
  }

  private handleRetry = () => {
    forceReloadBypassingCache();
  };

  render() {
    if (this.state.hasError && this.state.recovering) {
      return (
        <div
          className="flex min-h-screen items-center justify-center"
          style={{
            backgroundColor: 'var(--color-bg, #0d1117)',
            color: 'var(--color-muted, #8b949e)',
          }}
        >
          <p className="text-sm">Updating to the latest version…</p>
        </div>
      );
    }
    if (this.state.hasError) {
      return (
        <div
          className="flex min-h-screen flex-col items-center justify-center gap-3"
          style={{
            backgroundColor: 'var(--color-bg, #0d1117)',
            color: 'var(--color-muted, #8b949e)',
          }}
        >
          <p
            className="text-base font-medium"
            style={{ color: 'var(--color-text, #e6edf3)' }}
          >
            Failed to load activities
          </p>
          <p className="text-xs">{this.state.message}</p>
          <button
            type="button"
            onClick={this.handleRetry}
            className="mt-1 rounded-md px-4 py-1.5 text-sm font-medium text-white"
            style={{
              backgroundColor: 'var(--color-accent, #0c4a6e)',
              color: 'var(--color-on-accent, #ffffff)',
            }}
          >
            Retry
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
