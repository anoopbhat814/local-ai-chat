import app from './app';
import { ENV } from './core/config/env.config';
import { RegistryService } from './core/services/registry.service';
import { MockResponder } from './providers/mock/mock-responder';
import { DeepseekResponder } from './providers/deepseek/deepseek-responder';

// Bootstrap registration of responders
RegistryService.register(new MockResponder());
RegistryService.register(new DeepseekResponder());

// Start server
app.listen(ENV.PORT, () => {
  console.log(`===============================================`);
  console.log(`🚀 Compatible OpenAI Server started successfully`);
  console.log(`📡 Listening on: http://localhost:${ENV.PORT}`);
  console.log(`🩺 Health check: http://localhost:${ENV.PORT}/health`);
  console.log(`===============================================`);
}); // reload trigger 25
