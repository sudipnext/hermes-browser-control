// What the control bar says the agent is doing, from the method it runs.
import { Methods } from "@hermes-browser-control/shared";

const LABELS: Record<string, string> = {
  [Methods.TabsList]: "Looking at tabs",
  [Methods.TabCreate]: "Opening a tab",
  [Methods.TabClose]: "Closing a tab",
  [Methods.TabSelect]: "Switching tabs",
  [Methods.Navigate]: "Loading a page",
  [Methods.Screenshot]: "Looking at the page",
  [Methods.Click]: "Clicking",
  [Methods.MouseMove]: "Moving the pointer",
  [Methods.Drag]: "Dragging",
  [Methods.Scroll]: "Scrolling",
  [Methods.Type]: "Typing",
  [Methods.Key]: "Pressing keys",
  [Methods.ReadPage]: "Reading the page",
  [Methods.Find]: "Searching the page",
  [Methods.GetText]: "Reading the page",
  [Methods.FormInput]: "Filling in a form",
  [Methods.Evaluate]: "Running a script",
  [Methods.Dialog]: "Answering a dialog",
  [Methods.WaitFor]: "Waiting for the page",
  [Methods.Batch]: "Running several steps",
  [Methods.ReadConsole]: "Reading the console",
  [Methods.ReadNetwork]: "Reading network requests",
  [Methods.TabsFinish]: "Finishing up",
  [Methods.UserRequest]: "Waiting for you",
  [Methods.UserWait]: "Waiting for you",
};

/** A short present-tense label, or null for methods the user needn't see. */
export function activityLabel(method: string | null | undefined): string | null {
  if (!method) return null;
  return LABELS[method] ?? "Working";
}
