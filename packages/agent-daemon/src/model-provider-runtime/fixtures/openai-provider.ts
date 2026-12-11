import { createProviderMain } from "../child-main.js";
import { OpenAICompatibleProvider } from "../openai-adapter.js";

const provider = new OpenAICompatibleProvider();
createProviderMain({
  configure: (config) => provider.configure(config),
  listModels: () => provider.listModels(),
  probe: () => provider.probe(),
  generate: (params, emit, signal) => provider.generate(params, emit, signal)
});
