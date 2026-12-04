import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { Note } from './parts';

/** one tab failing while it draws must not take the page down with it */
export default class PanelBoundary extends Component<{ name: string; children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // eslint-disable-next-line no-console
    console.error(`system status: the ${this.props.name} tab failed`, error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <Note level="bad" title={`The ${this.props.name} tab could not be drawn.`}>
        <p>{this.state.error.message} The other tabs are not affected.</p>
        <button type="button" className="btn sm outline" onClick={() => this.setState({ error: null })}>
          Try again
        </button>
      </Note>
    );
  }
}
