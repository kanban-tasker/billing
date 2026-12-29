import { startTelemetry } from './telemetry/instrumentation.js';
import { StartupStageDiagnostics } from './telemetry/StartupStageDiagnostics.js';

// Initialize instrumentation before application composition loads Winston or HTTP.
await new StartupStageDiagnostics().measureAsync('telemetry', () => startTelemetry());
await import('./startApplication.js');
