import { deriveAdminKeyId, generateGatewayAdminKeyMaterial } from './gateway/adminKey';

const adminKey = generateGatewayAdminKeyMaterial();
const keyId = deriveAdminKeyId(adminKey);

console.log('\n# Generated 256-bit (32-byte) OmniDrop Gateway Admin Key (shown once):');
console.log(`# Key ID: ${keyId}`);
console.log(`GATEWAY_ADMIN_KEY=${adminKey}`);
console.log('\n# Set this exact GATEWAY_ADMIN_KEY value in both Gateway A and Gateway B environment variables.');
