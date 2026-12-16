import { AbilityConstant, ConfigurationConstant, UIAbility, Want } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { inbox, lifecycle } from '../bridge/System';

export default class EntryAbility extends UIAbility {
  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    this.context.getApplicationContext().setColorMode(ConfigurationConstant.ColorMode.COLOR_MODE_NOT_SET);
    inbox.receive(this.context, want);
  }

  onNewWant(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    inbox.receive(this.context, want);
  }

  onWindowStageCreate(stage: window.WindowStage): void {
    // Keep content inside the native status bar / navigation indicator.
    stage.getMainWindowSync().setWindowLayoutFullScreen(false)
      .catch(() => {})
      .then(() => stage.loadContent('pages/Index'));
  }

  onForeground(): void {
    lifecycle.update(true);
  }

  onBackground(): void {
    lifecycle.update(false);
  }
}
