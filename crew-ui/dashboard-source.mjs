import { readFileSync } from 'node:fs'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')

// Keep the original tag boundaries and the shared scope of the main script.
export const dashboardSource = read('./index.html')
  .replace('/* crew-include:skin-boot */', () => read('./scripts/skin-boot.js'))
  .replace('/* crew-include:styles */', () => [
    './styles/base.css',
    './styles/sessions-and-panels.css',
    './styles/flows.css',
    './styles/tickets-and-operator.css',
    './styles/controls.css',
    './styles/ticket-detail.css',
    './styles/design.css',
    './styles/responsive.css',
  ].map(read).join(''))
  .replace('/* crew-include:zoom-media */', () => read('./scripts/zoom-media.js'))
  .replace('/* crew-include:skin-mount */', () => read('./scripts/skin-mount.js'))
  .replace('/* crew-include:main */', () => [
    './scripts/state.js',
    './scripts/project-status.js',
    './scripts/factory-configuration.js',
    './scripts/navigation.js',
    './scripts/elements.js',
    './scripts/review-and-scheduling.js',
    './scripts/board.js',
    './scripts/human-actions.js',
    './scripts/flow-templates.js',
    './scripts/flow-stages.js',
    './scripts/flow-runs.js',
    './scripts/flow-stop.js',
    './scripts/ticket-controls.js',
    './scripts/first-steps.js',
    './scripts/sidebar-and-inspection.js',
    './scripts/render.js',
    './scripts/improvements-and-progress.js',
    './scripts/catalog.js',
    './scripts/costs.js',
    './scripts/optimization.js',
    './scripts/activity.js',
    './scripts/conversations.js',
    './scripts/operator-pane.js',
    './scripts/operator.js',
    './scripts/supervisor.js',
    './scripts/usage-and-events.js',
    './scripts/feed.js',
    './scripts/drawers.js',
    './scripts/design.js',
    './scripts/plan.js',
    './scripts/new-task.js',
    './scripts/stage-plan.js',
    './scripts/start.js',
  ].map(read).join(''))
  // Its own script tag, after the main one has started.
  .replace('/* crew-include:autopilot */', () => read('./scripts/autopilot.js'))
