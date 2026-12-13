import React, { useEffect, useMemo, useState } from "react";
import { navigateTo, toolSegments, useLocation } from "../../../src/ui/navigation.mjs";
import { configureVoiceCloneRuntime, getVoiceCloneHealth } from "./api";
import { VoiceCloneNavigationContext } from "./navigation";
import { Nav } from "./Nav";
import StartPage from "./StartPage";
import EnrollmentPage from "./EnrollmentPage";
import VoicesPage from "./VoicesPage";
import SynthesisPage from "./SynthesisPage";
import "./selfVoiceClone.css";

type Runtime = {
  toolId?: string;
  apiBasePath?: string;
  healthPath?: string;
  homePath?: string;
  storagePrefix?: string;
};

const DEFAULT_RUNTIME: Runtime = {
  toolId: "self-voice-clone",
  apiBasePath: "/api/tools/self-voice-clone/v1",
  healthPath: "/api/tools/self-voice-clone/health",
  homePath: "/tools/self-voice-clone",
  storagePrefix: "tools.self-voice-clone",
};

export default function SelfVoiceCloneTool({ runtime: runtimeProp }: { runtime?: Runtime }) {
  const runtime = useMemo(() => ({ ...DEFAULT_RUNTIME, ...(runtimeProp || {}) }), [runtimeProp]);
  const { pathname } = useLocation();
  const [health, setHealth] = useState<"checking" | "ready" | "unavailable">("checking");
  configureVoiceCloneRuntime(runtime);

  useEffect(() => {
    let cancelled = false;
    getVoiceCloneHealth()
      .then(() => { if (!cancelled) setHealth("ready"); })
      .catch(() => { if (!cancelled) setHealth("unavailable"); });
    return () => { cancelled = true; };
  }, [runtime]);

  const homePath = String(runtime.homePath || DEFAULT_RUNTIME.homePath).replace(/\/+$/, "");
  const [section] = toolSegments(pathname, homePath);
  const Page = section === "enrollment"
    ? EnrollmentPage
    : section === "voices"
      ? VoicesPage
      : section === "synthesis"
        ? SynthesisPage
        : StartPage;

  return (
    <VoiceCloneNavigationContext.Provider value={{ homePath, navigate: navigateTo }}>
      <div className="self-voice-clone-tool">
        <Nav health={health} />
        {health === "unavailable" ? (
          <div className="vclone-runtime-alert" role="alert">
            Voice API unavailable. Run <code>npm run setup:self-voice-clone</code>, then restart the workspace.
          </div>
        ) : null}
        <main className="self-voice-clone-main">
          <Page />
        </main>
      </div>
    </VoiceCloneNavigationContext.Provider>
  );
}
