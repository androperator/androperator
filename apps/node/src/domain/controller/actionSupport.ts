import type { ActiveSession } from "../../adapters/android-bridge/activeSession.js";
import { ERROR_CODES } from "../../contracts/errors.js";
import type { Execution, ExecutionAction } from "../../contracts/execution.js";
import { notificationMediaActions } from "../../contracts/notifications.js";
import { isHostInputAction } from "../actions/hostInput.js";

/** These need the installed Operator's service, permissions or resources. */
const OPERATOR_ONLY_ACTIONS = new Set<string>([
  ...notificationMediaActions,
  "set_wallpaper",
  "show_toast",
  "cancel_toast",
  "set_on_screen_log",
  "clear_on_screen_log",
  "start_recording",
  "stop_recording",
]);

function unsupportedReason(session: ActiveSession, action: ExecutionAction): string | undefined {
  if (OPERATOR_ONLY_ACTIONS.has(action.type)) {
    return "it requires the installed Operator";
  }
  if (action.type === "close_app" && action.params?.applicationId === session.app) {
    return "stopping the app under test would stop the controller. Use 'androperator controller use operator'";
  }
  if (isHostInputAction(action)) return "device-specific buttons need the operator controller";
  if (session.droidSim && action.type === "press_key" && ["home", "recents"].includes(action.params?.key?.trim().toLowerCase() ?? "")) {
    return "DroidSim has no launcher or recents screen";
  }
  return undefined;
}

/** Reject the whole execution before dispatch so an unsupported step cannot follow partial effects. */
export function findUnsupportedSessionAction(session: ActiveSession, execution: Execution) {
  for (const action of execution.actions) {
    const reason = unsupportedReason(session, action);
    if (reason !== undefined) {
      return {
        code: ERROR_CODES.CONTROLLER_ACTION_UNSUPPORTED,
        message: `${action.type} is not supported by the uiautomator controller on ${session.deviceId}: ${reason}.`,
        details: { actionId: action.id, actionType: action.type, app: session.app },
      };
    }
  }
  return undefined;
}
