import { Autocomplete, Field, h, Section, type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { RpcStub } from "capnweb";
import type { ProjectsConfiguratorRpc, ProjectsConfiguratorValues } from "./projects-configurator-types";

// Typed, not `satisfies`: this package emits declarations, which can't spell the inferred type.
const spec: ConfiguratorUISpec<RpcStub<ProjectsConfiguratorRpc>, ProjectsConfiguratorValues> = {
  initial: {},

  isReady({ values }) {
    return typeof values.project === "string" && values.project.length > 0;
  },

  // A project URL ends in the project's name (`<base>/<project>`, names.ts).
  initialValuesFromResourceUrl({ resourceUrl }) {
    const last = new URL(resourceUrl).pathname.split("/").filter(Boolean).pop();
    try {
      return last ? { project: decodeURIComponent(last) } : {};
    } catch {
      return {};
    }
  },

  resourceUrl({ values, ui }) {
    return ui.resourceUrl(values.project ?? "");
  },

  render({ values, setValues, ui }) {
    return <Section>
      <Field label="Project" description="One of your projects. Create and import them on the Projects page.">
        <Autocomplete
          name="project"
          value={values.project}
          placeholder="Search your projects..."
          loadOptions={query => ui.listProjects(query)}
          onChange={project => setValues({ project: project ?? undefined })}
        />
      </Field>
    </Section>;
  },
};

export default spec;
