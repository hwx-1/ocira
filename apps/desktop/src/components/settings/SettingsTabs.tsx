import React from "react";
import { useSettings } from "./context";
import { Tabs } from "radix-ui";

type PanelProps = { value: string; label: string; children: React.ReactNode };

export function SettingsTab({ value, children }: PanelProps) {
  // Preserve drafts, confirmations and input state when moving between tabs.
  return <Tabs.Content forceMount value={value} className="settings-tab-panel">{children}</Tabs.Content>;
}

export function SettingsTabs({ label, toolbar, children }: {
  label: string;
  toolbar?: React.ReactNode;
  children: React.ReactElement<PanelProps>[];
}) {
  const { tabRequest } = useSettings();
  const first = children.find(child => child.props.value === tabRequest?.value) ?? children[0];
  const [active, setActive] = React.useState(first.props.value);
  React.useLayoutEffect(() => {
    if (tabRequest) setActive(first.props.value);
  }, [tabRequest, first.props.value]);
  return (
    <Tabs.Root value={active} onValueChange={setActive}>
      <Tabs.List aria-label={label} className="settings-tabs">
        {children.map(({ props }) =>
          <Tabs.Trigger type="button" value={props.value} key={props.value}>{props.label}</Tabs.Trigger>
        )}
      </Tabs.List>
      {toolbar}
      {children}
    </Tabs.Root>
  );
}
