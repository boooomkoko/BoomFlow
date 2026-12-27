import { Component, type ErrorInfo, type ReactNode } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { IconPlaceholder } from "@/components/ui/icons/icon-placeholder";

interface PluginErrorBoundaryProps {
  pluginId: string;
  children: ReactNode;
}

interface PluginErrorBoundaryState {
  error: Error | null;
}

export class PluginErrorBoundary extends Component<
  PluginErrorBoundaryProps,
  PluginErrorBoundaryState
> {
  state: PluginErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): PluginErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[PluginErrorBoundary]", this.props.pluginId, error, info.componentStack);
  }

  componentDidUpdate(prevProps: PluginErrorBoundaryProps): void {
    if (prevProps.pluginId !== this.props.pluginId && this.state.error) {
      this.setState({ error: null });
    }
  }

  render(): ReactNode {
    if (!this.state.error) {
      return this.props.children;
    }

    return (
      <div className="space-y-3">
        <Alert variant="destructive">
          <IconPlaceholder
            lucide="AlertTriangle"
            hugeicons="Alert02Icon"
            remixicon="RiAlertLine"
            aria-hidden="true"
          />
          <AlertTitle>Plugin View Crashed ({this.props.pluginId})</AlertTitle>
          <AlertDescription className="break-all font-mono text-xs">
            {this.state.error.message || "Unexpected rendering error."}
          </AlertDescription>
        </Alert>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => this.setState({ error: null })}
        >
          Reload Plugin View
        </Button>
      </div>
    );
  }
}
