const startup = ["parentStartup", "firstDelegation", "subsequentDelegation", "spawnToRequest", "requestToCompletion"];
const preparation = ["discovery", "configuration", "trustLookup", "permissionVerification", "repeatedDiscovery"];
const foreground = ["submissionToCompletion", "queueWait", "execution", "taskCompletion"];
const background = [...foreground, "acknowledgement"];
const history = ["historyRead", "historyWrite", "historyCleanup"];

export const benchmarkScenarios: Readonly<Record<string, readonly string[]>> = {
  startup,
  "startup-instructions": startup,
  "startup-local-extension": startup,
  "preparation-1": preparation,
  "preparation-10": preparation,
  "preparation-50": preparation,
  "foreground-1": foreground,
  "foreground-2": foreground,
  "foreground-3": foreground,
  "background-1": background,
  "background-2": background,
  "background-3": background,
  activity: ["activityProcessing", "activityRendering"],
  "history-small": history,
  "history-large": history,
  inspector: ["inspectorOpen", "inspectorNavigation", "inspectorRefresh"],
};
