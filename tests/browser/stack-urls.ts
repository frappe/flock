// Default to the dev stack ports; scripts/dev.sh honors the same overrides so a
// separate checkout can run the suite against its own stack.
export const gatewayOrigin=`http://127.0.0.1:${process.env.SERVER_PORT??7880}`;
export const signalUrl=`ws://127.0.0.1:${process.env.SERVER_PORT??7880}/signal`;
export const demoOrigin=`http://127.0.0.1:${process.env.DEMO_PORT??7881}`;
export const turnPort=Number(process.env.TURN_PORT??3478),turnTlsPort=Number(process.env.TURN_TLS_PORT??5349);
export const turnUdpUrl=`turn:127.0.0.1:${turnPort}?transport=udp`;
// Framework example backends default to 7892/7893; override when a sibling
// checkout already runs them on the machine.
export const reactDemoPort=Number(process.env.REACT_DEMO_PORT??7892);
export const vueDemoPort=Number(process.env.VUE_DEMO_PORT??7893);
export const reactDemoOrigin=`http://127.0.0.1:${reactDemoPort}`;
export const vueDemoOrigin=`http://127.0.0.1:${vueDemoPort}`;
