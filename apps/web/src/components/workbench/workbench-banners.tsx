"use client";

import React, { useCallback } from "react";
import { useShallow } from "zustand/react/shallow";
import { DismissibleNotice } from "@/components/workbench/dismissible-notice";
import { SetupGuidePanel } from "@/components/workbench/setup-guide-panel";
import {
  useWorkbenchStore,
  useWorkbenchStoreApi,
} from "@/stores/workbench-store-provider";

export const WorkbenchBanners = React.memo(function WorkbenchBanners() {
  const storeApi = useWorkbenchStoreApi();
  const { authNotice, showSetupGuide, authState } = useWorkbenchStore(
    useShallow((s) => ({
      authNotice: s.authNotice,
      showSetupGuide: s.showSetupGuide,
      authState: s.authState,
    }))
  );

  const handleDismissNotice = useCallback(() => {
    storeApi.getState().setAuthNotice(null);
  }, [storeApi]);

  const shouldShowSetup = Boolean(
    showSetupGuide && authState && !authState.configured
  );

  if (!authNotice && !shouldShowSetup) {
    return null;
  }

  return (
    <>
      {authNotice ? (
        <DismissibleNotice
          kind={authNotice.kind}
          text={authNotice.text}
          onDismiss={handleDismissNotice}
        />
      ) : null}

      {shouldShowSetup && authState ? (
        <SetupGuidePanel
          missingVars={authState.missingVars}
          callbackUrl={authState.callbackUrl}
        />
      ) : null}
    </>
  );
});
