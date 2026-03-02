import { useCallback, useState } from 'react';

const KEY_TRIGGERS = 'syncvault.settings.showAdvancedTriggers';
const KEY_ACTIONS = 'syncvault.settings.showAdvancedActions';

function readBool(key: string): boolean {
  try {
    return localStorage.getItem(key) === 'true';
  } catch {
    return false;
  }
}

export interface PipelineSettings {
  showAdvancedTriggers: boolean;
  showAdvancedActions: boolean;
  setShowAdvancedTriggers: (v: boolean) => void;
  setShowAdvancedActions: (v: boolean) => void;
}

export function usePipelineSettings(): PipelineSettings {
  const [showAdvancedTriggers, _setTriggers] = useState(() => readBool(KEY_TRIGGERS));
  const [showAdvancedActions, _setActions] = useState(() => readBool(KEY_ACTIONS));

  const setShowAdvancedTriggers = useCallback((v: boolean) => {
    _setTriggers(v);
    try {
      localStorage.setItem(KEY_TRIGGERS, String(v));
    } catch {
      /* SSR */
    }
  }, []);

  const setShowAdvancedActions = useCallback((v: boolean) => {
    _setActions(v);
    try {
      localStorage.setItem(KEY_ACTIONS, String(v));
    } catch {
      /* SSR */
    }
  }, []);

  return {
    showAdvancedTriggers,
    showAdvancedActions,
    setShowAdvancedTriggers,
    setShowAdvancedActions,
  };
}
