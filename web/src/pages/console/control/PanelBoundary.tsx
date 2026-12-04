import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { Glyph } from './widgets';

/** one panel throwing while it renders must not take the room down with it */
export default class PanelBoundary extends Component<{ name: string; id?: string; children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // eslint-disable-next-line no-console
    console.error(`control room panel "${this.props.name}" failed`, error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <section className="ctl-panel" id={this.props.id}>
        <div className="ctl-pb">
          <div className="ctl-fail" role="alert">
            <Glyph tone="bad" size={16} />
            <div>
              <b>The {this.props.name} panel failed to draw.</b> {this.state.error.message} The other panels are not affected.
            </div>
            <button type="button" className="btn sm outline" onClick={() => this.setState({ error: null })}>
              Try again
            </button>
          </div>
        </div>
      </section>
    );
  }
}
