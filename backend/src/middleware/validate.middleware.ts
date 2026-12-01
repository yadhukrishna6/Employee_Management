import { Request, Response, NextFunction } from 'express';
import { AnyZodObject, ZodError } from 'zod';
import { sendError } from '../utils/response';

export const validateRequest = (schema: AnyZodObject) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      // Sanitize query params: prune empty strings so optional validations work seamlessly
      const sanitizedQuery: Record<string, any> = {};
      if (req.query) {
        for (const [key, value] of Object.entries(req.query)) {
          if (value !== '' && value !== undefined && value !== null) {
            sanitizedQuery[key] = value;
          }
        }
      }

      const parsed = await schema.parseAsync({
        body: req.body,
        query: sanitizedQuery,
        params: req.params,
      });

      // Attach validated data back to request
      if (parsed.body) req.body = parsed.body;
      if (parsed.query) req.query = parsed.query as any;
      if (parsed.params) req.params = parsed.params as any;

      next();
    } catch (error) {
      if (error instanceof ZodError) {
        const formattedErrors = error.errors.map((err) => ({
          field: err.path.join('.'),
          message: err.message,
        }));
        return sendError(res, 'Validation failed', 422, formattedErrors);
      }
      return sendError(res, 'Invalid request data', 400);
    }
  };
};
