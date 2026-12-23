import { defineEnvVars } from "@sveltejs/kit/env";

const optionalString = (value: string | undefined) => value ?? "";

export const variables = defineEnvVars({
  HEXA_TRANSCRIPTION_URL: { schema: optionalString },
  HEXA_TRANSCRIPTION_MODEL: { schema: optionalString },
  HEXA_TRANSCRIPTION_API_KEY: { schema: optionalString },
  GOWA_BASE_URL: { schema: optionalString },
  GOWA_USERNAME: { schema: optionalString },
  GOWA_PASSWORD: { schema: optionalString },
  GOWA_WEBHOOK_SECRET: { schema: optionalString },
  GOWA_DEVICE_ID: { schema: optionalString },
  HEXA_OLLAMA_URL: { schema: optionalString },
  HEXA_OLLAMA_VISION_MODEL: { schema: optionalString },
  HEXA_PUBLIC_APP_URL: { schema: optionalString },
  OPENAI_OAUTH_PUBLIC_ENABLED: { schema: optionalString },
});
