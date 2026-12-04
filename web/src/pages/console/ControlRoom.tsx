import { useState } from 'react';
import { useDocTitle } from '../../lib/hooks';
import './control.css';
import './control-ops.css';
import './control-prove.css';
import ActivityLog from './control/ActivityLog';
import { ControlProvider } from './control/data';
import EventVersionsPanel from './control/EventVersionsPanel';
import HeaderStrip from './control/HeaderStrip';
import InvariantsPanel from './control/InvariantsPanel';
import PanelBoundary from './control/PanelBoundary';
import PipelineRail from './control/PipelineRail';
import QueuesPanel from './control/QueuesPanel';
import ScenariosPanel from './control/ScenariosPanel';
import ServicesPanel from './control/ServicesPanel';
import SimulatorsPanel from './control/SimulatorsPanel';
import StatusBar from './control/StatusBar';
import TracePanel from './control/TracePanel';

/** The control room: the operations room of the platform. Everything on it is read from the running system, and every switch acts on it. */
export default function ControlRoom() {
  useDocTitle('Control room');
  const [log, setLog] = useState(false);
  return (
    <ControlProvider>
      <div className="ctl">
        <HeaderStrip onActivity={() => setLog(true)} />
        <StatusBar />
        <PanelBoundary name="pipeline" id="ctl-rail">
          <PipelineRail />
        </PanelBoundary>
        <div className="ctl-run">
          <PanelBoundary name="services and workers" id="ctl-services">
            <ServicesPanel />
          </PanelBoundary>
          <PanelBoundary name="queues" id="ctl-queues">
            <QueuesPanel />
          </PanelBoundary>
        </div>
        <PanelBoundary name="invariants" id="ctl-invariants">
          <InvariantsPanel />
        </PanelBoundary>
        <PanelBoundary name="simulators" id="ctl-sims">
          <SimulatorsPanel />
        </PanelBoundary>
        <PanelBoundary name="event versions" id="ctl-versions">
          <EventVersionsPanel />
        </PanelBoundary>
        <PanelBoundary name="trace explorer" id="trace">
          <TracePanel />
        </PanelBoundary>
        <PanelBoundary name="scenarios" id="ctl-scenarios">
          <ScenariosPanel />
        </PanelBoundary>
        <ActivityLog open={log} onClose={() => setLog(false)} />
      </div>
    </ControlProvider>
  );
}
