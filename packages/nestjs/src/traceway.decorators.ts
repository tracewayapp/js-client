import { startSpan, endSpan } from "@tracewayapp/backend";

export function Span(name?: string): MethodDecorator {
  return function (
    target: object,
    propertyKey: string | symbol,
    descriptor: PropertyDescriptor,
  ) {
    const originalMethod = descriptor.value;
    const spanName = name || String(propertyKey);

    const wrapped = function (this: unknown, ...args: unknown[]) {
      const span = startSpan(spanName);

      try {
        const result = originalMethod.apply(this, args);

        if (result && typeof result.then === "function") {
          return result
            .then((value: unknown) => {
              endSpan(span);
              return value;
            })
            .catch((error: unknown) => {
              endSpan(span);
              throw error;
            });
        }

        endSpan(span);
        return result;
      } catch (error) {
        endSpan(span);
        throw error;
      }
    };

    if (typeof originalMethod === "function") {
      Object.defineProperty(wrapped, "name", {
        value: originalMethod.name,
        configurable: true,
      });
      const reflect = Reflect as unknown as {
        getMetadataKeys?: (t: object) => unknown[];
        getMetadata?: (k: unknown, t: object) => unknown;
        defineMetadata?: (k: unknown, v: unknown, t: object) => void;
      };
      if (
        typeof reflect.getMetadataKeys === "function" &&
        typeof reflect.getMetadata === "function" &&
        typeof reflect.defineMetadata === "function"
      ) {
        for (const key of reflect.getMetadataKeys(originalMethod)) {
          reflect.defineMetadata(
            key,
            reflect.getMetadata(key, originalMethod),
            wrapped,
          );
        }
      }
    }

    descriptor.value = wrapped;

    return descriptor;
  };
}
