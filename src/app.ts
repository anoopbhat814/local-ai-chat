import express from 'express';
import cors from 'cors';
import chatRoutes from './api/routes/chat.routes';
import { ChatController } from './api/controllers/chat.controller';
import { AppError } from './core/domain/errors';

const app = express();

// Middlewares
app.use(cors());
app.use(express.json({ limit: '50mb' }));

// Logger middleware
app.use((req, res, next) => {
  console.log(`[HTTP] ${req.method} ${req.path}`);
  next();
});

// Health check endpoint
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
});

// API Routes
app.use('/v1', chatRoutes);

// Ollama Compatibility Routes
app.get('/api/tags', (req, res) => {
  res.status(200).json({
    models: [
      {
        name: 'deepseek-chat',
        model: 'deepseek-chat',
        modified_at: new Date().toISOString(),
        size: 0,
        digest: 'sha256:deepseek-chat',
        details: {
          format: 'gguf',
          family: 'llama',
          families: null,
          parameter_size: '67B',
          quantization_level: 'Q4_K_M'
        }
      },
      {
        name: 'deepseek-reasoner',
        model: 'deepseek-reasoner',
        modified_at: new Date().toISOString(),
        size: 0,
        digest: 'sha256:deepseek-reasoner',
        details: {
          format: 'gguf',
          family: 'llama',
          families: null,
          parameter_size: '67B',
          quantization_level: 'Q4_K_M'
        }
      }
    ]
  });
});
app.post('/api/chat', ChatController.createOllamaCompletion);

// Catch-all route
app.use((req, res) => {
  res.status(404).json({
    error: {
      message: `Endpoint ${req.method} ${req.path} not found.`,
      type: 'invalid_request_error',
      param: null,
      code: null
    }
  });
});

// Central Error Handler middleware
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error('[Unhandled Error]', err);
  const statusCode = err instanceof AppError ? err.statusCode : 500;
  res.status(statusCode).json({
    error: {
      message: err.message || 'Internal server error.',
      type: err.name || 'api_error',
      param: null,
      code: null
    }
  });
});

export default app;
