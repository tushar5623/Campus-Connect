import 'dotenv/config';

const getPort = () => {
  const portFlagIndex = process.argv.indexOf('--port');
  const portFlagValue = portFlagIndex >= 0 ? process.argv[portFlagIndex + 1] : undefined;
  const inlinePortFlag = process.argv.find((argument) => argument.startsWith('--port='));
  const rawPort = portFlagValue || inlinePortFlag?.split('=')[1] || process.env.PORT || '5000';
  const port = Number(rawPort);

  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid server port: ${rawPort}`);
  }

  return port;
};

export const config = {
  // PieApp supplies the configured port as `--port <number>`.
  // PORT remains supported for local development and other hosting providers.
  port: getPort(),
  mongoUri: process.env.MONGO_URI,
  corsOrigins: [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:5174",
    "http://127.0.0.1:5174",
    "https://campus-connect-murex.vercel.app",
    "https://api-campusconnect.me",
    "http://localhost",
    "https://localhost",
    "capacitor://localhost"
  ]
};
