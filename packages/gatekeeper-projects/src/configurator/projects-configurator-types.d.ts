// The contract between the Projects configurator frame and `ProjectsConfiguratorUI`. The frame is
// transpiled on its own and can't import runtime code, so the shapes it trades are declared here.

export type ProjectsConfiguratorValues = {
  /** The chosen project's name. */
  project?: string;
};

export interface ProjectsConfiguratorRpc {
  /** The user's projects whose name or description contains `query`. */
  listProjects(query: string): Promise<{ value: string; title: string; subtitle?: string }[]>;
  /** The resource URL that binds the user's project `project`. */
  resourceUrl(project: string): Promise<string>;
}
