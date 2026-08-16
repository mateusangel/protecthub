import 'dotenv/config';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { getDatabaseStatus, getPrismaClient } from './prisma-client.js';
import { getStockAlertType } from './notification-utils.js';
import { createClient } from '@supabase/supabase-js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const uploadDir = path.join(__dirname, 'public', 'uploads');
fs.mkdirSync(uploadDir, { recursive: true });

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json());
// Serve uploaded logos
app.use('/uploads', express.static(uploadDir));

// Multer for file uploads
import multer from 'multer';
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '.png';
    const name = Date.now() + '-' + Math.random().toString(36).substring(7);
    cb(null, name + ext);
  },
});
const upload = multer({ storage });

// Memory storage for logo uploads (não salva em disco, apenas em memória)
const logoStorage = multer.memoryStorage();
const uploadLogo = multer({ 
  storage: logoStorage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB max
});

// Initialize Supabase Storage Client
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_ANON_KEY;
let supabase = null;

if (supabaseUrl && supabaseKey) {
  supabase = createClient(supabaseUrl, supabaseKey);
  console.log('✅ Supabase Storage inicializado com sucesso.');
} else {
  console.warn('⚠️ Variáveis SUPABASE_URL ou SUPABASE_ANON_KEY não configuradas.');
}

// CORS configuration for Vercel / cross-origin requests
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') {
    return res.sendStatus(200);
  }
  next();
});

// Initialize Prisma Client
let prisma = getPrismaClient();
let useDatabase = false;

if (prisma) {
  try {
    await prisma.$queryRaw`SELECT 1`;
    useDatabase = true;
    console.log('🗄️  Modo: PostgreSQL via Prisma (Supabase) — dados persistidos no banco.');
  } catch (err) {
    console.warn('⚠️ PostgreSQL indisponível no momento. Usando fallback em memória.', err);
    try {
      await prisma.$disconnect();
    } catch (_) {
      // ignore disconnect error during fallback
    }
    prisma = null;
    useDatabase = false;
    delete global.__backendPrisma;
    console.log('📦  Modo: In-Memory (banco não configurado) — dados voláteis (reiniciam com o servidor).');
  }
} else {
  console.log('📦  Modo: In-Memory (banco não configurado) — dados voláteis (reiniciam com o servidor).');
}

// =================== STATE ===================
let passwordResetTokens: Record<string, { email: string; expires: number }> = {};

// =================== UTILITY FUNCTIONS ===================
function getEPIStatus(currentQty: number, minQty: number): EPIStatus {
  if (currentQty <= 0) return 'out_of_stock';
  if (currentQty <= minQty) return 'low';
  return 'normal';
}

// Map Prisma EPI status string to TypeScript EPIStatus
function mapDbStatusToEPIStatus(dbStatus: string): EPIStatus {
  if (dbStatus === 'esgotado') return 'out_of_stock';
  if (dbStatus === 'baixo') return 'low';
  return 'normal';
}

function mapEPIStatusToDb(status: EPIStatus): string {
  if (status === 'out_of_stock') return 'esgotado';
  if (status === 'low') return 'baixo';
  return 'normal';
}

// Compute CA status based on validity date
function computeCaStatus(caNumber: string | null | undefined, caValidade: Date | null | undefined): string {
  if (!caNumber) return 'sem_ca';
  if (!caValidade) return 'sem_ca';
  const now = new Date();
  const validUntil = new Date(caValidade);
  const diffMs = validUntil.getTime() - now.getTime();
  const diffDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
  if (diffDays < 0) return 'vencido';
  if (diffDays <= 30) return 'vencendo';
  return 'valido';
}

// Map Prisma EPI model → TypeScript EPIItem
function mapPrismaEPI(e: any): EPIItem {
  const caStatus = computeCaStatus(e.caNumber, e.caValidade);
  return {
    id: e.id,
    code: e.code,
    name: e.name,
    category: e.category as any,
    unit: e.unit,
    currentQty: e.currentQty,
    minQty: e.minQty,
    location: e.location,
    manufacturer: e.manufacturer ?? undefined,
    caNumber: e.caNumber ?? undefined,
    caValidade: e.caValidade instanceof Date ? e.caValidade.toISOString() : (e.caValidade ?? undefined),
    caStatus,
    notes: e.notes ?? undefined,
    updatedAt: e.updatedAt instanceof Date ? e.updatedAt.toISOString() : e.updatedAt,
    status: mapDbStatusToEPIStatus(e.status),
    businessUnitId: e.businessUnitId ?? undefined,
    businessUnitName: e.businessUnit?.name ?? undefined,
    businessUnitType: e.businessUnit?.type as any,
  };
}

// Map Prisma User model → TypeScript User
function mapPrismaUser(u: any): User {
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role as any,
    status: u.status as any,
    createdAt: u.createdAt instanceof Date ? u.createdAt.toISOString() : u.createdAt,
    lastLogin: u.lastLogin ? (u.lastLogin instanceof Date ? u.lastLogin.toISOString() : u.lastLogin) : undefined,
    department: u.department ?? undefined,
    businessUnitId: u.businessUnitId ?? undefined,
    businessUnitName: u.businessUnit?.name ?? undefined,
    businessUnitType: u.businessUnit?.type as any,
  };
}

function canManageCompanyAccess(userRole?: string | null): boolean {
  return userRole === 'admin' || userRole === 'dono';
}

function canManageUserRole(currentUserRole?: string | null, targetUserRole?: string | null): boolean {
  if (!currentUserRole) return false;
  if (currentUserRole === 'dono') return true;
  if (currentUserRole === 'admin') return targetUserRole !== 'dono';
  return false;
}

// Map Prisma Movement → TypeScript Movement
function mapPrismaMovement(m: any): Movement {
  return {
    id: m.id,
    epiId: m.epiId,
    epiCode: m.epiCode,
    epiName: m.epiName,
    type: m.type as any,
    quantity: m.quantity,
    responsibleId: m.responsibleId ?? '',
    responsibleName: m.responsibleName,
    reason: m.reason ?? '',
    recipient: m.recipient ?? undefined,
    date: m.date instanceof Date ? m.date.toISOString() : m.date,
    notes: m.notes ?? undefined,
    businessUnitId: m.businessUnitId ?? undefined,
    businessUnitName: m.businessUnit?.name ?? undefined,
    // Campos para termo de responsabilidade
    recipientName: m.recipientName ?? undefined,
    recipientEmail: m.recipientEmail ?? undefined,
    recipientRole: m.recipientRole ?? undefined,
    signatureData: m.signatureData ?? undefined,
    signedAt: m.signedAt instanceof Date ? m.signedAt.toISOString() : m.signedAt,
    termAccepted: m.termAccepted ?? false,
  };
}

function mapPrismaFacilityChecklistTemplate(t: any) {
  return {
    id: t.id,
    name: t.name,
    description: t.description ?? undefined,
    companyId: t.companyId ?? undefined,
    createdByUserId: t.createdByUserId ?? undefined,
    isActive: t.isActive ?? true,
    createdAt: t.createdAt instanceof Date ? t.createdAt.toISOString() : t.createdAt,
    updatedAt: t.updatedAt instanceof Date ? t.updatedAt.toISOString() : t.updatedAt,
    items: (t.items || []).map((item: any) => ({
      id: item.id,
      templateId: item.templateId,
      title: item.title,
      roomName: item.roomName ?? undefined,
      description: item.description ?? undefined,
      type: item.type ?? 'check',
      isCritical: item.isCritical ?? false,
    })),
  };
}

function mapPrismaFacilityChecklistSignature(s: any) {
  return {
    id: s.id,
    sessionId: s.sessionId,
    roomName: s.roomName,
    signerId: s.signerId ?? undefined,
    signerName: s.signerName,
    signatureData: s.signatureData,
    signedAt: s.signedAt instanceof Date ? s.signedAt.toISOString() : s.signedAt,
  };
}

function mapPrismaFacilityChecklistSession(s: any) {
  return {
    id: s.id,
    templateId: s.templateId,
    companyId: s.companyId ?? undefined,
    createdByUserId: s.createdByUserId ?? undefined,
    createdByName: s.createdByName ?? undefined,
    assignedUserId: s.assignedUserId ?? undefined,
    assigneeName: s.assigneeName ?? undefined,
    collaboratorsText: s.collaboratorsText ?? undefined,
    roomName: s.roomName,
    mode: s.mode ?? 'individual',
    notes: s.notes ?? undefined,
    status: s.status ?? 'open',
    generatedFromItemId: s.generatedFromItemId ?? undefined,
    createdAt: s.createdAt instanceof Date ? s.createdAt.toISOString() : s.createdAt,
    updatedAt: s.updatedAt instanceof Date ? s.updatedAt.toISOString() : s.updatedAt,
    template: s.template ? mapPrismaFacilityChecklistTemplate(s.template) : undefined,
    signatures: (s.signatures || []).map(mapPrismaFacilityChecklistSignature),
  };
}

function mapPrismaMaintenanceEquipment(e: any) {
  return {
    id: e.id,
    name: e.name,
    code: e.code ?? undefined,
    categoryId: e.categoryId ?? undefined,
    categoryName: e.category?.name ?? undefined,
    companyId: e.companyId ?? undefined,
    location: e.location ?? undefined,
    serialNumber: e.serialNumber ?? undefined,
    manufacturer: e.manufacturer ?? undefined,
    status: e.status ?? 'operating',
    installDate: e.installDate instanceof Date ? e.installDate.toISOString() : e.installDate,
    lastPreventiveDate: e.lastPreventiveDate instanceof Date ? e.lastPreventiveDate.toISOString() : e.lastPreventiveDate,
    nextPreventiveDate: e.nextPreventiveDate instanceof Date ? e.nextPreventiveDate.toISOString() : e.nextPreventiveDate,
    createdAt: e.createdAt instanceof Date ? e.createdAt.toISOString() : e.createdAt,
    updatedAt: e.updatedAt instanceof Date ? e.updatedAt.toISOString() : e.updatedAt,
  };
}

function mapPrismaMaintenanceWorkOrder(w: any) {
  return {
    id: w.id,
    equipmentId: w.equipmentId ?? undefined,
    equipmentName: w.equipment?.name ?? undefined,
    title: w.title,
    description: w.description,
    detailedDescription: w.detailedDescription ?? undefined,
    priority: w.priority ?? 'medium',
    status: w.status ?? 'open',
    problemType: w.problemType ?? 'fault',
    evidenceUrl: w.evidenceUrl ?? undefined,
    evidenceNotes: w.evidenceNotes ?? undefined,
    preventiveMaintenance: Boolean(w.preventiveMaintenance),
    createdByUserId: w.createdByUserId ?? undefined,
    assignedToUserId: w.assignedToUserId ?? undefined,
    dueAt: w.dueAt instanceof Date ? w.dueAt.toISOString() : w.dueAt,
    resolvedAt: w.resolvedAt instanceof Date ? w.resolvedAt.toISOString() : w.resolvedAt,
    createdAt: w.createdAt instanceof Date ? w.createdAt.toISOString() : w.createdAt,
    updatedAt: w.updatedAt instanceof Date ? w.updatedAt.toISOString() : w.updatedAt,
    maintenanceAlertSent: Boolean(w.maintenanceAlertSent),
  };
}

function mapPrismaMaintenanceAlert(a: any) {
  return {
    id: a.id,
    companyId: a.companyId ?? undefined,
    equipmentId: a.equipmentId ?? undefined,
    workOrderId: a.workOrderId ?? undefined,
    title: a.title,
    message: a.message,
    type: a.type ?? 'preventive',
    status: a.status ?? 'open',
    createdAt: a.createdAt instanceof Date ? a.createdAt.toISOString() : a.createdAt,
  };
}

// Map Prisma AuditLog → TypeScript AuditLog
function mapPrismaLog(l: any): AuditLog {
  return {
    id: l.id,
    timestamp: l.timestamp instanceof Date ? l.timestamp.toISOString() : l.timestamp,
    userId: l.userId ?? '',
    userName: l.userName,
    userRole: l.userRole as any,
    action: l.action,
    details: l.details,
    ip: l.ip ?? undefined,
  };
}

// Map Prisma Notification → TypeScript EmailNotification
function mapPrismaNotification(n: any): EmailNotification {
  return {
    id: n.id,
    timestamp: n.timestamp instanceof Date ? n.timestamp.toISOString() : n.timestamp,
    recipient: n.recipient,
    subject: n.subject,
    body: n.body,
    type: n.type as any,
    read: n.read,
  };
}

// Utility to add an audit log in the database
async function addAuditLog(userId: string, userName: string, userRole: any, action: string, details: string) {
  if (!useDatabase || !prisma) {
    console.warn('⚠️ Banco não disponível; não foi possível registrar o audit log.');
    return;
  }

  try {
    await prisma.auditLog.create({
      data: {
        userId,
        userName,
        userRole,
        action,
        details,
        ip: '127.0.0.1',
      },
    });
  } catch (err) {
    console.error('Erro ao salvar audit log:', err);
  }
}

// Helper function to send email via Resend API
async function sendResendEmail(to: string, subject: string, textBody: string) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.warn('⚠️ RESEND_API_KEY não configurada no .env. Ignorando envio real de e-mail.');
    return;
  }

  // O domínio gratuito do Resend (onboarding@resend.dev) envia apenas para o e-mail cadastrado na conta.
  // Faremos um fallback inteligente caso os e-mails dos administradores não sejam autorizados na Sandbox.
  const toList = to.split(',').map(email => email.trim());

  // Formata o corpo do e-mail em HTML
  const htmlBody = `
    <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #e2e8f0; border-radius: 12px; background-color: #ffffff; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.1);">
      <h2 style="color: #0f2c59; border-bottom: 2px solid #059669; padding-bottom: 10px; margin-top: 0; display: flex; align-items: center; gap: 8px;">
        🛡️ FORMULA EPI - Alerta de Estoque
      </h2>
      <div style="white-space: pre-wrap; font-size: 14px; color: #334155; line-height: 1.6; background-color: #f8fafc; padding: 15px; border-radius: 8px; border: 1px solid #f1f5f9;">${textBody.replace(/\n/g, '<br>')}</div>
      <hr style="border: 0; border-top: 1px solid #e2e8f0; margin: 20px 0;" />
      <p style="font-size: 11px; color: #94a3b8; text-align: center; margin: 0;">Esta é uma notificação automática gerada pelo sistema de Gestão de Estoque FormulaEpi.</p>
    </div>
  `;

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: 'FormulaEPI <onboarding@resend.dev>',
        to: toList,
        subject: subject,
        html: htmlBody
      })
    });

    if (response.ok) {
      const data = await response.json();
      console.log(`✉️ E-mail enviado com sucesso via Resend! ID: ${data.id}`);
    } else {
      const errText = await response.text();
      console.error(`❌ Erro no envio de e-mail via Resend (Status ${response.status}):`, errText);
    }
  } catch (err) {
    console.error('❌ Falha de conexão ao tentar enviar e-mail via Resend:', err);
  }
}


// Utility to trigger auto-email notification
async function triggerMaintenanceAlertEmail(alert: { title: string; message: string; equipmentName?: string | null; companyId?: string | null }) {
  const recipients: string[] = [];
  const base = process.env.RESEND_TO_EMAIL || 'farmaceutica@formulaplusrj.com.br';
  if (base) recipients.push(base);

  if (useDatabase && prisma && alert.companyId) {
    const company = await prisma.company.findUnique({ where: { id: alert.companyId } });
    if (company?.alertEmail) recipients.push(company.alertEmail);
  }

  const uniqueRecipients = [...new Set(recipients.filter(Boolean))];
  if (uniqueRecipients.length === 0) return;

  const subject = `🛠️ MANUTENÇÃO: ${alert.title}`;
  const textBody = `${alert.message}${alert.equipmentName ? `\n\nEquipamento: ${alert.equipmentName}` : ''}\n\nSistema ProtectHub - Monitoramento de manutenção.`;

  await Promise.all(uniqueRecipients.map((recipient) => sendResendEmail(recipient, subject, textBody)));
}

async function triggerEmailNotification(epi: EPIItem, previousQty: number) {
  const type = getStockAlertType(epi.currentQty, previousQty, epi.minQty);
  let subject = '';
  let body = '';

  // Se não há tipo de alerta (estoque não mudou para estado de alerta), retorna
  if (!type) return;

  // Verifica se o alerta de estoque baixo já foi enviado - se sim, não envia novamente
  if (type === 'low_stock' && epi.lowStockAlertSent) {
    console.log(`✓ Alerta de estoque baixo para ${epi.name} já foi enviado. Ignorando.`);
    return;
  }

  if (type === 'out_of_stock' && epi.lowStockAlertSent) {
    console.log(`✓ Alerta de produto esgotado para ${epi.name} já foi enviado. Ignorando.`);
    return;
  }

  let recipientEmail = process.env.RESEND_TO_EMAIL || 'farmaceutica@formulaplusrj.com.br';
  try {
    if (useDatabase && prisma && epi.businessUnitId) {
      const bu = await prisma.businessUnit.findUnique({ where: { id: epi.businessUnitId }, include: { company: true } });
      if (bu && bu.company && bu.company.alertEmail) {
        recipientEmail = bu.company.alertEmail;
      }
    }
    // If company-specific email not set, fallback to master account alert email (if configured)
    if ((!recipientEmail || recipientEmail === process.env.RESEND_TO_EMAIL || recipientEmail === 'farmaceutica@formulaplusrj.com.br') && useDatabase && prisma) {
      try {
        const master = await prisma.user.findUnique({ where: { email: 'mateusangeljr@gmail.com' } });
        if (master) {
          recipientEmail = master.alertEmail || master.email || recipientEmail;
        }
      } catch (err) {
        // ignore
      }
    }
  } catch (err) {
    console.warn('Não foi possível obter e-mail da company; usando fallback.', err);
  }

  if (type === 'out_of_stock') {
    subject = `🚨 URGENTE: Produto Esgotado - ${epi.name}`;
    body = `Atenção Administrador,\n\nO produto abaixo ESGOTOU COMPLETAMENTE no estoque:\n\n• Produto: ${epi.name} (${epi.code})\n• Categoria: ${epi.category}\n• Quantidade Atual: 0 ${epi.unit}\n• Quantidade Mínima: ${epi.minQty} ${epi.unit}\n• Localização: ${epi.location}\n• Data do Alerta: ${new Date().toLocaleString('pt-BR')}\n\nPor favor, providencie a emissão do pedido de compra de reposição.`;
  } else if (type === 'low_stock') {
    subject = `⚠️ ALERTA: Estoque Mínimo Atingido - ${epi.name}`;
    body = `Atenção Administrador,\n\nO produto abaixo atingiu ou ficou abaixo da quantidade mínima configurada:\n\n• Produto: ${epi.name} (${epi.code})\n• Categoria: ${epi.category}\n• Quantidade Atual: ${epi.currentQty} ${epi.unit}\n• Quantidade Mínima: ${epi.minQty} ${epi.unit}\n• Localização: ${epi.location}\n• Data do Alerta: ${new Date().toLocaleString('pt-BR')}\n\nRecomenda-se providenciar o reabastecimento antes que o item esgote.`;
  }

  if (type) {
    if (useDatabase && prisma) {
      try {
        await prisma.notification.create({
          data: {
            recipient: recipientEmail,
            subject,
            body,
            type,
            read: false,
            epiId: epi.id,
          },
        });

        // ✅ Marca como enviado para não reenviar
        await prisma.ePI.update({
          where: { id: epi.id },
          data: {
            lowStockAlertSent: true,
            lastLowStockAlertDate: new Date(),
          },
        });

        console.log(`📧 Alerta de estoque enviado para ${recipientEmail}: ${subject}`);
      } catch (err) {
        console.error('Erro ao salvar notificação:', err);
      }
    } else {
      console.warn('⚠️ Banco não disponível; a notificação não foi persistida.');
    }

    // Dispara o envio real de e-mail em background via Resend API
    sendResendEmail(recipientEmail, subject, body);

    await addAuditLog('system', 'Sistema de Notificações', 'admin', `Notificação Enviada (${type})`, `Disparado e-mail para ${recipientEmail}: ${subject}`);
  }
}

// ✅ Função para alertar sobre CA vencido (uma única vez)
async function triggerCAExpirationAlert(epi: EPIItem) {
  // Se não tem CA ou CA já expirou e alerta foi enviado, não faz nada
  if (!epi.caNumber || !epi.caValidade) return;
  if (epi.caExpirationAlertSent) {
    console.log(`✓ Alerta de CA vencido para ${epi.name} já foi enviado. Ignorando.`);
    return;
  }

  // Verifica se o CA está vencido
  const today = new Date();
  const caExpiryDate = new Date(epi.caValidade);
  if (caExpiryDate > today) {
    console.log(`✓ CA de ${epi.name} ainda é válido. Sem alerta necessário.`);
    return;
  }

  // CA está vencido e alerta ainda não foi enviado
  let recipientEmail = process.env.RESEND_TO_EMAIL || 'farmaceutica@formulaplusrj.com.br';
  try {
    if (useDatabase && prisma && epi.businessUnitId) {
      const bu = await prisma.businessUnit.findUnique({ where: { id: epi.businessUnitId }, include: { company: true } });
      if (bu && bu.company && bu.company.alertEmail) {
        recipientEmail = bu.company.alertEmail;
      }
    }
    if ((!recipientEmail || recipientEmail === process.env.RESEND_TO_EMAIL || recipientEmail === 'farmaceutica@formulaplusrj.com.br') && useDatabase && prisma) {
      try {
        const master = await prisma.user.findUnique({ where: { email: 'mateusangeljr@gmail.com' } });
        if (master) {
          recipientEmail = master.alertEmail || master.email || recipientEmail;
        }
      } catch (err) {
        // ignore
      }
    }
  } catch (err) {
    console.warn('Não foi possível obter e-mail da company; usando fallback.', err);
  }

  const subject = `⏰ ALERTA: Certificado de Aprovação (CA) Vencido - ${epi.name}`;
  const body = `Atenção Administrador,\n\nO Certificado de Aprovação (CA) do produto abaixo EXPIROU:\n\n• Produto: ${epi.name} (${epi.code})\n• Categoria: ${epi.category}\n• Número do CA: ${epi.caNumber}\n• Data de Vencimento: ${epi.caValidade.toLocaleDateString('pt-BR')}\n• Localização: ${epi.location}\n• Data do Alerta: ${new Date().toLocaleString('pt-BR')}\n\n⚠️ IMPORTANTE: Este produto não pode ser mais utilizado até que o CA seja renovado ou o produto seja substituído.\n\nPor favor, tome as medidas necessárias para renovar o CA ou descartar o produto.`;

  if (useDatabase && prisma) {
    try {
      await prisma.notification.create({
        data: {
          recipient: recipientEmail,
          subject,
          body,
          type: 'ca_expired',
          read: false,
          epiId: epi.id,
        },
      });

      // ✅ Marca como enviado para não reenviar
      await prisma.ePI.update({
        where: { id: epi.id },
        data: {
          caExpirationAlertSent: true,
          lastCaExpirationAlertDate: new Date(),
        },
      });

      console.log(`📧 Alerta de CA vencido enviado para ${recipientEmail}: ${subject}`);
    } catch (err) {
      console.error('Erro ao salvar notificação de CA vencido:', err);
    }
  }

  // Dispara o envio real de e-mail
  sendResendEmail(recipientEmail, subject, body);
  await addAuditLog('system', 'Sistema de Notificações', 'admin', `Alerta de CA Vencido`, `Disparado e-mail para ${recipientEmail}: ${subject}`);
}

// =================== API ROUTES ===================

// Database Status
app.get('/api/database-status', (_req, res) => {
  res.json(getDatabaseStatus());
});

// =================== CA LOOKUP (PROXY PARA API DO GOVERNO) ===================
// Consulta o CA na API pública do Ministério do Trabalho (CAEPI).
// A API oficial tem sido instável em produção; por isso tentamos múltiplos endpoints
// e retornamos um fallback seguro em vez de quebrar a aplicação.
async function lookupCaFromGovernment(caNumber: string) {
  const normalizedCa = caNumber.trim();
  const candidateUrls = [
    `https://consultacaepi.mte.gov.br/api/certificado/${normalizedCa}`,
    `https://www.consultacaepi.mte.gov.br/api/certificado/${normalizedCa}`,
    `https://consultacaepi.mte.gov.br/api/certificado?numero=${encodeURIComponent(normalizedCa)}`,
    `https://www.consultacaepi.mte.gov.br/api/certificado?numero=${encodeURIComponent(normalizedCa)}`,
  ];

  let lastError: any = null;

  for (const caUrl of candidateUrls) {
    try {
      const govRes = await fetch(caUrl, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'FormulaEPI-System/1.0',
        },
        signal: AbortSignal.timeout(7000),
      });

      if (govRes.ok) {
        const data = await govRes.json().catch(() => null);
        if (data) {
          const productName = data.nomeProduto || data.descricao || data.nome || data.produto || null;
          const manufacturer = data.nomeEmpresa || data.fabricante || data.fabricanteNome || data.nomeFabricante || null;
          const caValidade = data.dataValidade || data.validade || data.data_validade || data.validadeCertificado || data.dataExpiracao || null;

          return {
            found: true,
            caNumber: normalizedCa,
            productName,
            manufacturer,
            caValidade,
            rawData: data,
          };
        }
      }

      if (govRes.status === 404) {
        return {
          found: false,
          caNumber: normalizedCa,
          message: 'CA não encontrado na base do Ministério do Trabalho.',
        };
      }

      lastError = new Error(`Status HTTP ${govRes.status}`);
    } catch (err) {
      lastError = err;
    }
  }

  return {
    found: null,
    caNumber: normalizedCa,
    message: lastError ? 'Não foi possível conectar à API do governo. Verifique o número do CA manualmente.' : 'API do governo temporariamente indisponível. O número do CA foi salvo, mas não foi possível validar automaticamente.',
  };
}

app.get('/api/ca-lookup/:caNumber', async (req, res) => {
  const { caNumber } = req.params;
  if (!caNumber || isNaN(Number(caNumber))) {
    return res.status(400).json({ error: 'Número de CA inválido. Informe apenas os dígitos.' });
  }

  try {
    const lookupResult = await lookupCaFromGovernment(caNumber);
    return res.json(lookupResult);
  } catch (err: any) {
    console.warn('⚠️ CA lookup falhou (timeout ou rede):', err?.message || err);
    return res.status(500).json({
      found: null,
      caNumber: caNumber.trim(),
      message: 'Não foi possível conectar à API do governo. Verifique o número do CA manualmente.',
      error: process.env.NODE_ENV === 'development' ? err?.message : undefined,
    });
  }
});

// =================== HELPERS PARA EMPRESA ===================

// Garante que um admin master tenha uma empresa padrão vinculada
async function ensureAdminCompany(userId: string) {
  if (!useDatabase || !prisma) return null;

  const adminUser = await prisma.user.findUnique({
    where: { id: userId },
    include: { businessUnit: { include: { company: true } }, adminAccount: true },
  });

  if (!adminUser) return null;

  // Se já tem empresa, retorna o companyId
  if (adminUser.businessUnit?.companyId) {
    return adminUser.businessUnit.companyId;
  }

  // Se é master admin sem businessUnit, cria empresa padrão
  if (adminUser.adminAccount) {
    try {
      const defaultCompanyName = `Empresa de ${adminUser.name}`;
      const company = await prisma.company.create({
        data: {
          name: defaultCompanyName,
          displayName: defaultCompanyName,
          sidebarColor: '#0066FF',
          headerColor: '#FFFFFF',
          textColor: '#FFFFFF',
          status: 'active',
        },
      });

      // Cria businessUnit Matriz padrão
      const businessUnit = await prisma.businessUnit.create({
        data: {
          name: 'Matriz',
          code: `MATRIZ-${Date.now()}`,
          type: 'matriz',
          companyId: company.id,
        },
      });

      // Vincula o admin à businessUnit
      await prisma.user.update({
        where: { id: userId },
        data: { businessUnitId: businessUnit.id },
      });

      return company.id;
    } catch (err) {
      console.error('Erro ao criar empresa padrão para master:', err);
      return null;
    }
  }

  // Se é admin de empresa (não master) sem businessUnit, tenta encontrar/criar uma empresa
  try {
    // Busca a primeira company ativa sem proprietário
    let company = await prisma.company.findFirst({
      where: { status: { in: ['active', 'pending'] } },
      orderBy: { createdAt: 'asc' },
    });

    // Se não encontrar nenhuma, cria uma nova
    if (!company) {
      company = await prisma.company.create({
        data: {
          name: `Empresa de ${adminUser.name}`,
          displayName: `Empresa de ${adminUser.name}`,
          status: 'active',
        },
      });
    }

    // Busca a Matriz desta company
    let businessUnit = await prisma.businessUnit.findFirst({
      where: { companyId: company.id, type: 'matriz' },
    });

    // Se não encontrar, cria
    if (!businessUnit) {
      businessUnit = await prisma.businessUnit.create({
        data: {
          name: 'Matriz',
          code: `MATRIZ-${company.id.substring(0, 8)}`,
          type: 'matriz',
          companyId: company.id,
        },
      });
    }

    // Vincula o admin à businessUnit
    await prisma.user.update({
      where: { id: userId },
      data: { businessUnitId: businessUnit.id },
    });

    return company.id;
  } catch (err) {
    console.error('Erro ao encontrar/criar empresa para admin:', err);
    return null;
  }
}

// =================== COLABORADORES (SCOPED POR EMPRESA) ===================

// Lista colaboradores da empresa do admin logado
app.get('/api/collaborators', async (req, res) => {
  if (!useDatabase || !prisma) return res.status(503).json({ error: 'Banco de dados não configurado.' });

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Token de sessão não fornecido.' });

  const parts = token.split('_');
  if (parts.length < 3 || parts[0] !== 'fmt') return res.status(401).json({ error: 'Token inválido.' });

  const userId = parts[1];
  try {
    const adminUser = await prisma.user.findUnique({
      where: { id: userId },
      include: { businessUnit: { include: { company: true } } },
    });
    if (!adminUser) return res.status(401).json({ error: 'Usuário não encontrado.' });
    if (!canManageCompanyAccess(adminUser.role)) return res.status(403).json({ error: 'Apenas administradores ou donos da conta podem gerenciar colaboradores.' });

    // Garante que o admin master tem uma empresa
    const companyId = await ensureAdminCompany(userId) || adminUser.businessUnit?.companyId;
    if (!companyId) return res.status(400).json({ error: 'Admin não está vinculado a uma empresa.' });

    // Busca todos usuários das business units desta empresa
    const companyUnits = await prisma.businessUnit.findMany({ where: { companyId }, select: { id: true } });
    const unitIds = companyUnits.map((u) => u.id);

    const collaborators = await prisma.user.findMany({
      where: { businessUnitId: { in: unitIds } },
      include: { businessUnit: true },
      orderBy: { createdAt: 'desc' },
    });

    return res.json(collaborators.map(mapPrismaUser));
  } catch (err) {
    console.error('Erro ao buscar colaboradores:', err);
    return res.status(500).json({ error: 'Erro ao buscar colaboradores.' });
  }
});

// Cria colaborador vinculado à empresa do admin logado
app.post('/api/collaborators', async (req, res) => {
  if (!useDatabase || !prisma) return res.status(503).json({ error: 'Banco de dados não configurado.' });

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Token de sessão não fornecido.' });

  const parts = token.split('_');
  if (parts.length < 3 || parts[0] !== 'fmt') return res.status(401).json({ error: 'Token inválido.' });

  const userId = parts[1];
  const { name, email, role, department, businessUnitId, password } = req.body;

  if (!name || !email || !role) {
    return res.status(400).json({ error: 'Nome, e-mail e perfil de acesso são obrigatórios.' });
  }

  try {
    const adminUser = await prisma.user.findUnique({
      where: { id: userId },
      include: { businessUnit: { include: { company: true } } },
    });
    if (!adminUser) return res.status(401).json({ error: 'Administrador não encontrado.' });
    if (!canManageCompanyAccess(adminUser.role)) return res.status(403).json({ error: 'Apenas administradores ou donos da conta podem criar colaboradores.' });

    // Garante que o admin master tem uma empresa
    const companyId = await ensureAdminCompany(userId) || adminUser.businessUnit?.companyId;
    if (!companyId) return res.status(400).json({ error: 'Admin não está vinculado a uma empresa.' });

    // Verifica que a businessUnit informada pertence à mesma empresa
    if (businessUnitId) {
      const targetUnit = await prisma.businessUnit.findUnique({ where: { id: businessUnitId } });
      if (!targetUnit || targetUnit.companyId !== companyId) {
        return res.status(403).json({ error: 'A unidade selecionada não pertence à sua empresa.' });
      }
    }

    const existing = await prisma.user.findUnique({ where: { email: email.toLowerCase() } });
    if (existing) return res.status(400).json({ error: 'Já existe um usuário cadastrado com este e-mail.' });

    // Senha padrão se não informada
    const initialPassword = password || 'epi@123';

    const newUser = await prisma.user.create({
      data: {
        name,
        email: email.toLowerCase(),
        password: initialPassword,
        role,
        status: 'active',
        department: department || 'Operacional',
        businessUnitId: businessUnitId || adminUser.businessUnitId || null,
      },
      include: { businessUnit: true },
    });

    await addAuditLog(adminUser.id, adminUser.name, adminUser.role, 'Colaborador Criado',
      `Admin ${adminUser.name} criou colaborador ${name} (${email}) com perfil ${role}.`);

    return res.status(201).json(mapPrismaUser(newUser));
  } catch (err) {
    console.error('Erro ao criar colaborador:', err);
    return res.status(500).json({ error: 'Erro ao criar colaborador.' });
  }
});

// Atualiza colaborador (com validação de empresa)
app.put('/api/collaborators/:id', async (req, res) => {
  if (!useDatabase || !prisma) return res.status(503).json({ error: 'Banco de dados não configurado.' });

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Token não fornecido.' });

  const parts = token.split('_');
  const adminUserId = parts[1];
  const { id } = req.params;
  const { name, email, role, status, department, businessUnitId } = req.body;

  try {
    const adminUser = await prisma.user.findUnique({
      where: { id: adminUserId },
      include: { businessUnit: true },
    });
    if (!adminUser || !canManageCompanyAccess(adminUser.role)) return res.status(403).json({ error: 'Acesso negado.' });

    const targetUser = await prisma.user.findUnique({ where: { id } });
    if (targetUser?.role === 'dono' && adminUser.role !== 'dono') {
      return res.status(403).json({ error: 'O administrador não pode editar ou remover o dono da conta.' });
    }

    const normalizedRole = role && adminUser.role === 'admin' && role === 'dono' ? null : role;
    if (adminUser.role === 'admin' && role === 'dono') {
      return res.status(403).json({ error: 'O administrador não pode elevar outro usuário a dono da conta.' });
    }

    const updated = await prisma.user.update({
      where: { id },
      data: {
        ...(name && { name }),
        ...(email && { email: email.toLowerCase() }),
        ...(normalizedRole && { role: normalizedRole }),
        ...(status && { status }),
        ...(department !== undefined && { department }),
        ...(businessUnitId !== undefined && { businessUnitId: businessUnitId === '' ? null : businessUnitId }),
      },
      include: { businessUnit: true },
    });

    await addAuditLog(adminUser.id, adminUser.name, adminUser.role, 'Colaborador Atualizado',
      `Atualizadas informações do colaborador ${updated.name} (${updated.email}).`);

    return res.json(mapPrismaUser(updated));
  } catch (err: any) {
    if (err?.code === 'P2025') return res.status(404).json({ error: 'Colaborador não encontrado.' });
    return res.status(500).json({ error: 'Erro ao atualizar colaborador.' });
  }
});

// Remove colaborador (com validação de empresa)
app.delete('/api/collaborators/:id', async (req, res) => {
  if (!useDatabase || !prisma) return res.status(503).json({ error: 'Banco de dados não configurado.' });

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Token não fornecido.' });

  const parts = token.split('_');
  const adminUserId = parts[1];
  const { id } = req.params;

  try {
    const adminUser = await prisma.user.findUnique({ where: { id: adminUserId } });
    if (!adminUser || !canManageCompanyAccess(adminUser.role)) return res.status(403).json({ error: 'Acesso negado.' });

    const targetUser = await prisma.user.findUnique({ where: { id } });
    if (targetUser?.role === 'dono' && adminUser.role !== 'dono') {
      return res.status(403).json({ error: 'O administrador não pode editar ou remover o dono da conta.' });
    }

    const deleted = await prisma.user.delete({ where: { id } });
    await addAuditLog(adminUser.id, adminUser.name, adminUser.role, 'Colaborador Excluído',
      `Removido colaborador ${deleted.name} (${deleted.email}).`);

    return res.json({ success: true, message: 'Colaborador excluído com sucesso.' });
  } catch (err: any) {
    if (err?.code === 'P2025') return res.status(404).json({ error: 'Colaborador não encontrado.' });
    return res.status(500).json({ error: 'Erro ao excluir colaborador.' });
  }
});

// =================== CA EXPIRY SCHEDULER ===================
// Verifica EPIs com CA próximo do vencimento e envia alertas via Resend
async function checkCaExpiry() {
  if (!useDatabase || !prisma) return;

  try {
    const now = new Date();
    const in30 = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);

    // EPIs com CA válido que vence nos próximos 30 dias (ou já vencido)
    const expiringEpis = await prisma.ePI.findMany({
      where: {
        caNumber: { not: null },
        caValidade: { not: null, lte: in30 },
      },
      include: { businessUnit: { include: { company: true } } },
    });

    for (const epi of expiringEpis) {
      if (!epi.caValidade) continue;
      const validUntil = new Date(epi.caValidade);
      const diffMs = validUntil.getTime() - now.getTime();
      const diffDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24));

      // Só envia nos marcos de 30, 15 e 7 dias (±1 dia de tolerância)
      const isAlertDay = [30, 15, 7].some((d) => Math.abs(diffDays - d) <= 1) || diffDays <= 0;
      if (!isAlertDay) continue;

      // Determina destinatário
      let recipientEmail = process.env.RESEND_TO_EMAIL || '';
      if (epi.businessUnit?.company?.alertEmail) {
        recipientEmail = epi.businessUnit.company.alertEmail;
      }
      if (!recipientEmail) continue;

      const statusLabel = diffDays <= 0 ? '❌ VENCIDO' : `⏳ Vence em ${diffDays} dia(s)`;
      const subject = `${statusLabel} — CA ${epi.caNumber} | ${epi.name}`;
      const body = `Atenção Administrador,\n\nO Certificado de Aprovação (CA) do EPI abaixo está ${diffDays <= 0 ? 'VENCIDO' : 'próximo do vencimento'}:\n\n• Produto: ${epi.name} (${epi.code})\n• Número do CA: ${epi.caNumber}\n• Validade do CA: ${validUntil.toLocaleDateString('pt-BR')}\n• Status: ${statusLabel}\n• Localização: ${epi.location}\n\nPor favor, providencie a renovação do CA junto ao fabricante ou substitua o produto.`;

      await sendResendEmail(recipientEmail, subject, body);

      // Persiste notificação no banco
      await prisma.notification.create({
        data: {
          recipient: recipientEmail,
          subject,
          body,
          type: 'general',
          read: false,
          epiId: epi.id,
        },
      }).catch(() => {});

      console.log(`🔔 Alerta de CA enviado: ${epi.name} (CA ${epi.caNumber}) — ${statusLabel}`);
    }
  } catch (err) {
    console.error('Erro no CA expiry scheduler:', err);
  }
}

// Executa o scheduler a cada 12 horas
setInterval(checkCaExpiry, 12 * 60 * 60 * 1000);
// Executa imediatamente ao iniciar (com delay de 10s para o banco estar pronto)
setTimeout(checkCaExpiry, 10000);



// Reset Demo Data
app.post('/api/reset-demo-data', async (_req, res) => {
  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado. Configure DATABASE_URL para restaurar os dados.' });
  }

  try {
    await prisma.notification.deleteMany();
    await prisma.auditLog.deleteMany();
    await prisma.movement.deleteMany();
    await prisma.ePI.deleteMany();
    await prisma.user.deleteMany();

    const { execSync } = await import('child_process');
    execSync('npx tsx prisma/seed.ts', { stdio: 'inherit', cwd: __dirname });

    return res.json({ success: true, message: 'Banco de dados restaurado com dados iniciais!' });
  } catch (err) {
    console.error('Erro ao resetar banco:', err);
    return res.status(500).json({ error: 'Erro ao resetar banco de dados.' });
  }
});

// =================== BUSINESS UNITS ===================

async function getOrCreateCompanyMatrix(tx: any, companyId: string, companyName?: string) {
  const existing = await tx.businessUnit.findMany({
    where: { companyId, type: 'matriz' },
    orderBy: { createdAt: 'asc' },
  });

  if (existing.length > 0) {
    if (existing.length > 1) {
      const [primary, ...duplicates] = existing;
      await Promise.all(duplicates.map((unit) => tx.businessUnit.delete({ where: { id: unit.id } })));
      return primary;
    }

    return existing[0];
  }

  const fallbackName = (companyName || 'Matriz').trim() || 'Matriz';
  const code = `MATRIZ-${companyId.substring(0, 8)}`.toUpperCase();

  return tx.businessUnit.create({
    data: {
      name: fallbackName,
      code,
      type: 'matriz',
      active: true,
      companyId,
    },
  });
}

app.get('/api/business-units', async (req, res) => {
  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  try {
    const companyId = typeof req.query.companyId === 'string' ? req.query.companyId : undefined;

    if (!companyId) {
      return res.json([]);
    }

    let units = await prisma.businessUnit.findMany({
      where: { companyId },
      orderBy: { createdAt: 'asc' },
    });

    const matrices = units.filter((u) => u.type === 'matriz');
    const others = units.filter((u) => u.type !== 'matriz');

    if (matrices.length > 1) {
      const [primary, ...duplicates] = matrices;
      await Promise.all(duplicates.map((unit) => prisma.businessUnit.delete({ where: { id: unit.id } })));
      units = [primary, ...others];
    } else if (units.length === 0) {
      const company = await prisma.company.findUnique({
        where: { id: companyId },
        select: { id: true, name: true, displayName: true },
      });

      const created = company ? await getOrCreateCompanyMatrix(prisma, companyId, company.displayName || company.name) : null;
      units = created ? [created] : [];
    }

    return res.json(units);
  } catch (err) {
    console.error('Erro ao buscar unidades:', err);
    return res.status(500).json({ error: 'Erro ao buscar unidades do banco.' });
  }
});

app.put('/api/business-units/:id', async (req, res) => {
  const { id } = req.params;
  const { name, type } = req.body;

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Token de sessão não fornecido.' });

  const parts = token.split('_');
  if (parts.length < 3 || parts[0] !== 'fmt') return res.status(401).json({ error: 'Token inválido.' });

  const currentUser = await prisma.user.findUnique({ where: { id: parts[1] } });
  if (!currentUser) return res.status(401).json({ error: 'Usuário não encontrado.' });
  if (!canManageCompanyAccess(currentUser.role)) return res.status(403).json({ error: 'Apenas administradores e donos da conta podem gerenciar filiais.' });

  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'O nome da unidade é obrigatório.' });
  }

  try {
    const updated = await prisma.businessUnit.update({
      where: { id },
      data: {
        name: name.trim(),
        ...(type ? { type: type === 'matriz' ? 'matriz' : 'filial' } : {}),
      },
    });

    return res.json(updated);
  } catch (err: any) {
    if (err?.code === 'P2025') return res.status(404).json({ error: 'Unidade não encontrada.' });
    console.error('Erro ao atualizar unidade:', err);
    return res.status(500).json({ error: 'Erro ao atualizar unidade no banco.' });
  }
});

app.post('/api/business-units', async (req, res) => {
  const { name, type = 'filial', companyId } = req.body;

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Token de sessão não fornecido.' });

  const parts = token.split('_');
  if (parts.length < 3 || parts[0] !== 'fmt') return res.status(401).json({ error: 'Token inválido.' });

  const currentUser = await prisma.user.findUnique({ where: { id: parts[1] } });
  if (!currentUser) return res.status(401).json({ error: 'Usuário não encontrado.' });
  if (!canManageCompanyAccess(currentUser.role)) return res.status(403).json({ error: 'Apenas administradores e donos da conta podem criar filiais.' });

  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'O nome da unidade é obrigatório.' });
  }

  const normalizedName = name.trim();
  const unitType = type === 'matriz' ? 'matriz' : 'filial';

  try {
    if (companyId && unitType === 'matriz') {
      const existingMatrices = await prisma.businessUnit.findMany({
        where: { companyId, type: 'matriz' },
        orderBy: { createdAt: 'asc' },
      });

      if (existingMatrices.length > 0) {
        if (existingMatrices.length > 1) {
          const [primary, ...duplicates] = existingMatrices;
          await Promise.all(duplicates.map((unit) => prisma.businessUnit.delete({ where: { id: unit.id } })));
          return res.json(primary);
        }

        return res.json(existingMatrices[0]);
      }
    }

    const code = `BU${Date.now().toString().slice(-4)}`.toUpperCase();
    const created = await prisma.businessUnit.create({
      data: {
        name: normalizedName,
        type: unitType,
        code,
        active: true,
        companyId: companyId || null,
      },
    });
    return res.status(201).json(created);
  } catch (err) {
    console.error('Erro ao criar unidade:', err);
    return res.status(500).json({ error: 'Erro ao criar unidade no banco.' });
  }
});

app.delete('/api/business-units/:id', async (req, res) => {
  const { id } = req.params;

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Token de sessão não fornecido.' });

  const parts = token.split('_');
  if (parts.length < 3 || parts[0] !== 'fmt') return res.status(401).json({ error: 'Token inválido.' });

  const currentUser = await prisma.user.findUnique({ where: { id: parts[1] } });
  if (!currentUser) return res.status(401).json({ error: 'Usuário não encontrado.' });
  if (!canManageCompanyAccess(currentUser.role)) return res.status(403).json({ error: 'Apenas administradores e donos da conta podem remover filiais.' });

  if (id === 'matriz') {
    return res.status(400).json({ error: 'A matriz não pode ser removida.' });
  }

  try {
    const unitToDelete = await prisma.businessUnit.findUnique({ where: { id } });
    if (unitToDelete?.type === 'matriz') {
      return res.status(400).json({ error: 'A matriz não pode ser removida.' });
    }

    const unitEpis = await prisma.ePI.findMany({
      where: { businessUnitId: id },
      select: { id: true },
    });
    const epiIds = unitEpis.map((e) => e.id);

    await prisma.$transaction([
      prisma.notification.deleteMany({ where: { epiId: { in: epiIds } } }),
      prisma.movement.deleteMany({ where: { businessUnitId: id } }),
      prisma.ePI.deleteMany({ where: { businessUnitId: id } }),
      prisma.user.updateMany({ where: { businessUnitId: id }, data: { businessUnitId: null } }),
      prisma.businessUnit.delete({ where: { id } }),
    ]);

    return res.json({ success: true, message: 'Filial excluída com sucesso. Usuários foram desvinculados.' });
  } catch (err) {
    console.error('Erro ao excluir unidade:', err);
    return res.status(500).json({ error: 'Erro ao excluir unidade no banco.' });
  }
});

// =================== COMPANIES ===================

function normalizeCnpj(raw: string | undefined | null): string {
  return String(raw || '').replace(/\D/g, '').slice(0, 14);
}

function isValidCnpjNumber(value: string | undefined | null): boolean {
  const digits = normalizeCnpj(value);
  if (digits.length !== 14) return false;
  if (/^(\d)\1{13}$/.test(digits)) return false;

  let sum = 0;
  let multiplier = 5;
  for (let index = 0; index < 12; index += 1) {
    sum += Number(digits.charAt(index)) * multiplier;
    multiplier = multiplier === 2 ? 9 : multiplier - 1;
  }

  let firstDigit = 11 - (sum % 11);
  if (firstDigit >= 10) firstDigit = 0;
  if (Number(digits.charAt(12)) !== firstDigit) return false;

  sum = 0;
  multiplier = 6;
  for (let index = 0; index < 13; index += 1) {
    sum += Number(digits.charAt(index)) * multiplier;
    multiplier = multiplier === 2 ? 9 : multiplier - 1;
  }

  let secondDigit = 11 - (sum % 11);
  if (secondDigit >= 10) secondDigit = 0;

  return Number(digits.charAt(13)) === secondDigit;
}

async function lookupCompanyDataByCnpj(cnpj: string) {
  const digits = normalizeCnpj(cnpj);
  if (digits.length !== 14 || !isValidCnpjNumber(digits)) {
    return { error: 'CNPJ inválido.' };
  }

  const endpoints = [
    `https://www.receitaws.com.br/v1/cnpj/${digits}`,
    `https://brasilapi.com.br/api/cnpj/v1/${digits}`,
  ];

  for (const endpoint of endpoints) {
    try {
      const response = await fetch(endpoint, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'Mozilla/5.0',
        },
        signal: AbortSignal.timeout(10000),
      });

      if (!response.ok) {
        continue;
      }

      const data = await response.json();

      if (data?.status === 'ERROR' || data?.message) {
        continue;
      }

      return {
        cnpj: digits,
        razaoSocial: data.razao_social || data.nome || data.razaoSocial || null,
        nomeFantasia: data.nome_fantasia || data.fantasia || data.nomeFantasia || null,
        naturezaJuridica: data.natureza_juridica || data.naturezaJuridica || null,
        municipio: data.municipio || null,
        uf: data.uf || null,
        statusCnpj: data.situacao || data.status || 'ativo',
        porte: data.porte?.descricao || data.porte || null,
        atividadePrincipal: Array.isArray(data.atividades_principais)
          ? data.atividades_principais[0]?.text || data.atividades_principais[0]?.descricao || null
          : (data.atividade_principal?.[0]?.text || data.atividade_principal?.[0]?.descricao || null),
        name: data.nome_fantasia || data.razao_social || data.nome || data.nomeFantasia || null,
        displayName: data.nome_fantasia || data.razao_social || data.nome || data.nomeFantasia || null,
        email: data.email || data.contato || null,
      };
    } catch (error) {
      console.warn('Erro ao consultar CNPJ no provedor externo:', error);
    }
  }

  return { error: 'Não foi possível consultar o CNPJ na Receita. Verifique o número ou tente novamente.' };
}

app.get('/api/cnpj/:cnpj', async (req, res) => {
  const { cnpj } = req.params;
  const result = await lookupCompanyDataByCnpj(cnpj);
  if ('error' in result) {
    return res.status(400).json({ error: result.error });
  }
  return res.json(result);
});

app.get('/api/companies', async (req, res) => {
  if (!useDatabase || !prisma) return res.status(503).json({ error: 'Banco de dados não configurado.' });
  try {
    // ✅ Filtro por status de pagamento
    const { paymentStatus } = req.query;
    
    const companies = await prisma.company.findMany({
      include: {
        payments: {
          where: {
            year: new Date().getFullYear(),
            month: new Date().getMonth() + 1,
          },
          orderBy: { createdAt: 'desc' },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    // ✅ Filtra por status se especificado
    if (paymentStatus) {
      const filtered = companies.filter((company) => {
        const thisMonthPayment = company.payments?.[0];
        if (paymentStatus === 'paid') return thisMonthPayment?.status === 'paid';
        if (paymentStatus === 'pending') return !thisMonthPayment || thisMonthPayment.status !== 'paid';
        if (paymentStatus === 'overdue') return thisMonthPayment?.status === 'overdue';
        return true;
      });
      return res.json(filtered);
    }

    return res.json(companies);
  } catch (err) {
    console.error('Erro ao buscar companies:', err);
    return res.status(500).json({ error: 'Erro ao buscar empresas no banco.' });
  }
});

app.post('/api/companies', async (req, res) => {
  const { name, displayName, cnpj, razaoSocial, nomeFantasia, naturezaJuridica, municipio, uf, statusCnpj, porte, atividadePrincipal, sidebarColor, headerColor, textColor, backgroundColor, sectionHeaderColor, sectionHeaderTextColor, buttonColor, buttonTextColor, logoUrl, alertEmail, dueDay, dueMonth, monthlyAmount, lastPaymentDate, email, password } = req.body;
  if (!useDatabase || !prisma) return res.status(503).json({ error: 'Banco de dados não configurado.' });
  if (!email || typeof email !== 'string' || !email.trim()) return res.status(400).json({ error: 'O e-mail do administrador da empresa é obrigatório.' });
  if (!password || typeof password !== 'string' || !password.trim()) return res.status(400).json({ error: 'A senha de acesso da empresa é obrigatória.' });
  // ✅ Valida data de vencimento obrigatória
  if (!dueDay || !dueMonth) return res.status(400).json({ error: 'Dia e mês de vencimento são obrigatórios para criar uma empresa.' });

  const normalizedEmail = email.trim().toLowerCase();
  const normalizedPassword = password.trim();
  const normalizedCnpj = normalizeCnpj(cnpj);
  const safeName = (name || '').trim() || `Empresa-${Date.now()}`;
  const safeDisplayName = (displayName || '').trim() || safeName;
  const safeDueDay = Number(dueDay);
  const safeDueMonth = Number(dueMonth);
  const safeMonthlyAmount = monthlyAmount !== undefined && monthlyAmount !== null && monthlyAmount !== '' ? Number(monthlyAmount) : 0;
  const safeLastPaymentDate = lastPaymentDate !== undefined && lastPaymentDate !== null && lastPaymentDate !== '' ? new Date(lastPaymentDate) : null;

  try {
    const existingUser = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    if (existingUser) return res.status(400).json({ error: 'Já existe um usuário cadastrado com este e-mail.' });

    const finalStatus = req.body.status === 'pending' ? 'active' : (req.body.status || 'active');

    const created = await prisma.$transaction(async (tx) => {
      const company = await tx.company.create({
        data: {
          name: safeName,
          displayName: safeDisplayName,
          cnpj: normalizedCnpj || null,
          razaoSocial: razaoSocial || null,
          nomeFantasia: nomeFantasia || null,
          naturezaJuridica: naturezaJuridica || null,
          municipio: municipio || null,
          uf: uf || null,
          statusCnpj: statusCnpj || null,
          porte: porte || null,
          atividadePrincipal: atividadePrincipal || null,
          sidebarColor: sidebarColor || '#0066FF',
          headerColor: headerColor || '#FFFFFF',
          textColor: textColor || '#FFFFFF',
          backgroundColor: backgroundColor || '#E6EDF8',
          sectionHeaderColor: sectionHeaderColor || '#0F2C59',
          sectionHeaderTextColor: sectionHeaderTextColor || '#FFFFFF',
          buttonColor: buttonColor || '#00ADEF',
          buttonTextColor: buttonTextColor || '#FFFFFF',
          logoUrl: logoUrl || undefined,
          alertEmail: alertEmail || undefined,
          dueDay: safeDueDay,
          dueMonth: safeDueMonth,
          monthlyAmount: safeMonthlyAmount,
          lastPaymentDate: safeLastPaymentDate,
          status: finalStatus,
        },
      });

      // Garante exatamente uma matriz por empresa
      const businessUnit = await getOrCreateCompanyMatrix(tx, company.id, company.displayName || company.name);

      const adminUser = await tx.user.create({
        data: {
          name: displayName || name.trim(),
          email: normalizedEmail,
          password: normalizedPassword,
          role: 'admin',
          department: 'Administrativo',
          status: 'active',
          businessUnitId: businessUnit.id, // Vincula o admin à Matriz
        },
      });

      return { company, adminUser, businessUnit };
    });

    return res.status(201).json({ ...created.company, adminUser: mapPrismaUser(created.adminUser) });
  } catch (err) {
    console.error('Erro ao criar company:', err);
    return res.status(500).json({ error: 'Erro ao criar empresa no banco.' });
  }
});

app.put('/api/companies/:id', async (req, res) => {
  const { id } = req.params;
  const { name, displayName, cnpj, razaoSocial, nomeFantasia, naturezaJuridica, municipio, uf, statusCnpj, porte, atividadePrincipal, sidebarColor, headerColor, textColor, backgroundColor, sectionHeaderColor, sectionHeaderTextColor, buttonColor, buttonTextColor, logoUrl, dueDay, dueMonth, monthlyAmount, lastPaymentDate, status, alertEmail } = req.body;
  if (!useDatabase || !prisma) return res.status(503).json({ error: 'Banco de dados não configurado.' });
  try {
    const normalizedCnpj = cnpj !== undefined ? normalizeCnpj(cnpj) : undefined;
    if (normalizedCnpj && normalizedCnpj.length !== 14) {
      return res.status(400).json({ error: 'CNPJ inválido.' });
    }

    const updated = await prisma.company.update({
      where: { id },
      data: {
        ...(name && typeof name === 'string' && name.trim() ? { name: name.trim() } : {}),
        ...(displayName !== undefined ? { displayName: displayName ? displayName.trim() : '' } : {}),
        ...(normalizedCnpj !== undefined ? { cnpj: normalizedCnpj || null } : {}),
        ...(razaoSocial !== undefined ? { razaoSocial: razaoSocial ? String(razaoSocial).trim() : null } : {}),
        ...(nomeFantasia !== undefined ? { nomeFantasia: nomeFantasia ? String(nomeFantasia).trim() : null } : {}),
        ...(naturezaJuridica !== undefined ? { naturezaJuridica: naturezaJuridica ? String(naturezaJuridica).trim() : null } : {}),
        ...(municipio !== undefined ? { municipio: municipio ? String(municipio).trim() : null } : {}),
        ...(uf !== undefined ? { uf: uf ? String(uf).trim() : null } : {}),
        ...(statusCnpj !== undefined ? { statusCnpj: statusCnpj ? String(statusCnpj).trim() : null } : {}),
        ...(porte !== undefined ? { porte: porte ? String(porte).trim() : null } : {}),
        ...(atividadePrincipal !== undefined ? { atividadePrincipal: atividadePrincipal ? String(atividadePrincipal).trim() : null } : {}),
        ...(sidebarColor !== undefined && { sidebarColor }),
        ...(headerColor !== undefined && { headerColor }),
        ...(textColor !== undefined && { textColor }),
        ...(backgroundColor !== undefined && { backgroundColor }),
        ...(sectionHeaderColor !== undefined && { sectionHeaderColor }),
        ...(sectionHeaderTextColor !== undefined && { sectionHeaderTextColor }),
        ...(buttonColor !== undefined && { buttonColor }),
        ...(buttonTextColor !== undefined && { buttonTextColor }),
        ...(logoUrl !== undefined ? { logoUrl: logoUrl ? String(logoUrl).trim() : null } : {}),
        ...(dueDay !== undefined ? { dueDay: dueDay === '' || dueDay === null ? null : Number(dueDay) } : {}),
        ...(dueMonth !== undefined ? { dueMonth: dueMonth === '' || dueMonth === null ? null : Number(dueMonth) } : {}),
        ...(monthlyAmount !== undefined ? { monthlyAmount: monthlyAmount === '' || monthlyAmount === null ? 0 : Number(monthlyAmount) } : {}),
        ...(lastPaymentDate !== undefined ? { lastPaymentDate: lastPaymentDate === '' || lastPaymentDate === null ? null : new Date(lastPaymentDate) } : {}),
        ...(alertEmail !== undefined ? { alertEmail: alertEmail ? String(alertEmail).trim() : null } : {}),
        ...(status !== undefined && { status }),
      },
    });
    return res.json(updated);
  } catch (err: any) {
    if (err?.code === 'P2025') return res.status(404).json({ error: 'Empresa não encontrada.' });
    console.error('Erro ao atualizar company:', err);
    return res.status(500).json({ error: 'Erro ao atualizar empresa no banco.' });
  }
});

app.delete('/api/companies/:id', async (req, res) => {
  const { id } = req.params;
  if (!useDatabase || !prisma) return res.status(503).json({ error: 'Banco de dados não configurado.' });

  try {
    const companyUnits = await prisma.businessUnit.findMany({
      where: { companyId: id },
      select: { id: true },
    });
    const unitIds = companyUnits.map((unit) => unit.id);

    const companyEpis = await prisma.ePI.findMany({
      where: { businessUnit: { companyId: id } },
      select: { id: true },
    });
    const epiIds = companyEpis.map((epi) => epi.id);

    await prisma.$transaction([
      prisma.maintenanceAlert.deleteMany({ where: { companyId: id } }),
      prisma.maintenanceWorkOrder.deleteMany({ where: { equipment: { companyId: id } } }),
      prisma.maintenanceEquipment.deleteMany({ where: { companyId: id } }),
      prisma.maintenanceCategory.deleteMany({ where: { companyId: id } }),
      prisma.facilityChecklistSignature.deleteMany({ where: { session: { companyId: id } } }),
      prisma.facilityChecklistSession.deleteMany({ where: { companyId: id } }),
      prisma.facilityChecklistTemplate.deleteMany({ where: { companyId: id } }),
      prisma.notification.deleteMany({ where: { epiId: { in: epiIds } } }),
      prisma.movement.deleteMany({ where: { businessUnit: { companyId: id } } }),
      prisma.ePI.deleteMany({ where: { businessUnit: { companyId: id } } }),
      prisma.user.deleteMany({ where: { businessUnit: { companyId: id } } }),
      prisma.businessUnit.deleteMany({ where: { companyId: id } }),
      prisma.company.delete({ where: { id } }),
    ]);

    return res.json({ success: true, message: 'Empresa e dados vinculados excluídos com sucesso.' });
  } catch (err: any) {
    if (err?.code === 'P2025') return res.status(404).json({ error: 'Empresa não encontrada.' });
    console.error('Erro ao deletar company:', err);
    return res.status(500).json({ error: 'Erro ao excluir empresa no banco.' });
  }
});

// =================== PAYMENT ENDPOINTS ===================

// ✅ Marca um mês/ano como pago e cria registro de pagamento
app.post('/api/payments/mark-paid', async (req, res) => {
  const { companyId, year, month, amount, paymentType, installments } = req.body;
  if (!useDatabase || !prisma) return res.status(503).json({ error: 'Banco de dados não configurado.' });
  if (!companyId || !year || !month || !amount) {
    return res.status(400).json({ error: 'Empresa, ano, mês e valor são obrigatórios.' });
  }

  try {
    const now = new Date();
    const paidTime = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`;

    // Verifica se já existe pagamento para esse mês
    const existingPayment = await prisma.payment.findFirst({
      where: { companyId, year: Number(year), month: Number(month) },
    });

    let payment;
    if (existingPayment) {
      // Atualiza pagamento existente
      payment = await prisma.payment.update({
        where: { id: existingPayment.id },
        data: {
          amount: Number(amount),
          paidDate: now,
          paidTime,
          paymentType: paymentType || 'avista',
          installments: installments ? Number(installments) : null,
          status: 'paid',
        },
      });
    } else {
      // Cria novo pagamento
      payment = await prisma.payment.create({
        data: {
          companyId,
          year: Number(year),
          month: Number(month),
          amount: Number(amount),
          paidDate: now,
          paidTime,
          paymentType: paymentType || 'avista',
          installments: installments ? Number(installments) : null,
          status: 'paid',
        },
      });
    }

    // Atualiza lastPaymentDate da empresa
    await prisma.company.update({
      where: { id: companyId },
      data: { lastPaymentDate: now },
    });

    await addAuditLog('system', 'Sistema de Pagamentos', 'admin', 'Pagamento Registrado', `Pagamento de R$ ${amount} registrado para ${month}/${year}. Tipo: ${paymentType}`);

    return res.status(201).json(payment);
  } catch (err) {
    console.error('Erro ao registrar pagamento:', err);
    return res.status(500).json({ error: 'Erro ao registrar pagamento no banco.' });
  }
});

// ✅ Obtém histórico de pagamentos de uma empresa
app.get('/api/payments/company/:companyId', async (req, res) => {
  const { companyId } = req.params;
  const { year } = req.query;
  if (!useDatabase || !prisma) return res.status(503).json({ error: 'Banco de dados não configurado.' });

  try {
    const payments = await prisma.payment.findMany({
      where: {
        companyId,
        ...(year && { year: Number(year) }),
      },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
    });

    return res.json(payments);
  } catch (err) {
    console.error('Erro ao buscar pagamentos:', err);
    return res.status(500).json({ error: 'Erro ao buscar pagamentos no banco.' });
  }
});

// ✅ Obtém status de pagamento do mês atual
app.get('/api/payments/company/:companyId/current-month', async (req, res) => {
  const { companyId } = req.params;
  if (!useDatabase || !prisma) return res.status(503).json({ error: 'Banco de dados não configurado.' });

  try {
    const now = new Date();
    const currentYear = now.getFullYear();
    const currentMonth = now.getMonth() + 1;

    const payment = await prisma.payment.findFirst({
      where: { companyId, year: currentYear, month: currentMonth },
    });

    return res.json({ paid: !!payment && payment.status === 'paid', payment: payment || null });
  } catch (err) {
    console.error('Erro ao buscar status de pagamento:', err);
    return res.status(500).json({ error: 'Erro ao buscar status de pagamento no banco.' });
  }
});

// Upload logo endpoint (multipart/form-data)
app.post('/api/companies/:id/logo', uploadLogo.single('logo'), async (req, res) => {
  const { id } = req.params;
  if (!useDatabase || !prisma) return res.status(503).json({ error: 'Banco de dados não configurado.' });
  if (!supabase) return res.status(503).json({ error: 'Supabase Storage não configurado.' });
  if (!req.file) return res.status(400).json({ error: 'Arquivo de logo obrigatório.' });
  
  try {
    // Buscar empresa atual para pegar logo anterior
    const company = await prisma.company.findUnique({ where: { id } });
    if (!company) return res.status(404).json({ error: 'Empresa não encontrada.' });

    // Se houver logo anterior, deletar do Supabase
    if (company.logoUrl) {
      try {
        // Extrair nome do arquivo da URL
        const fileName = company.logoUrl.split('/').pop();
        if (fileName) {
          await supabase.storage.from('logo').remove([fileName]);
          console.log(`✅ Logo anterior deletado: ${fileName}`);
        }
      } catch (deleteErr) {
        console.warn(`⚠️ Erro ao deletar logo anterior:`, deleteErr);
        // Continuar mesmo se falhar ao deletar
      }
    }

    // Gerar nome único para o arquivo
    const ext = path.extname(req.file.originalname) || '.png';
    const filename = `${id}-${Date.now()}${ext}`;
    
    // Fazer upload do novo logo
    const { error: uploadError, data: uploadData } = await supabase.storage
      .from('logo')
      .upload(filename, req.file.buffer, {
        contentType: req.file.mimetype,
        upsert: true, // Sobrescrever se existir
      });

    if (uploadError) {
      console.error('Erro ao fazer upload da logo:', uploadError);
      return res.status(500).json({ error: 'Erro ao fazer upload da logo.' });
    }

    // Gerar URL pública
    const url = `${supabaseUrl}/storage/v1/object/public/logo/${filename}`;

    // Atualizar banco de dados
    const updated = await prisma.company.update({
      where: { id },
      data: { logoUrl: url },
    });

    console.log(`✅ Logo atualizado com sucesso para empresa ${id}: ${filename}`);
    return res.json({ success: true, logoUrl: url, company: updated });
  } catch (err: any) {
    console.error('Erro ao salvar logo:', err);
    return res.status(500).json({ error: 'Erro ao salvar logo da empresa.' });
  }
});

// Get payment history for a company
app.get('/api/companies/:id/payments', async (req, res) => {
  const { id } = req.params;
  if (!useDatabase || !prisma) return res.status(503).json({ error: 'Banco de dados não configurado.' });
  try {
    const payments = await prisma.payment.findMany({
      where: { companyId: id },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
    });
    return res.json(payments);
  } catch (err) {
    console.error('Erro ao buscar pagamentos:', err);
    return res.status(500).json({ error: 'Erro ao buscar histórico de pagamentos.' });
  }
});

// Create or update payment with proof document upload
app.post('/api/companies/:id/payments', upload.single('proof'), async (req, res) => {
  const { id } = req.params;
  const { year, month, amount, paidDate, notes } = req.body;
  
  if (!useDatabase || !prisma) return res.status(503).json({ error: 'Banco de dados não configurado.' });
  if (!year || !month || amount === undefined) return res.status(400).json({ error: 'Ano, mês e valor são obrigatórios.' });
  
  const safeYear = Number(year);
  const safeMonth = Number(month);
  const safeAmount = Number(amount);
  
  if (isNaN(safeYear) || isNaN(safeMonth) || isNaN(safeAmount) || safeMonth < 1 || safeMonth > 12) {
    return res.status(400).json({ error: 'Ano, mês ou valor inválidos.' });
  }

  try {
    // Check if company exists
    const company = await prisma.company.findUnique({ where: { id } });
    if (!company) return res.status(404).json({ error: 'Empresa não encontrada.' });

    let proofUrl = '';
    if (req.file) {
      proofUrl = `/uploads/${req.file.filename}`;
    }

    // Use upsert to create or update payment
    const payment = await prisma.payment.upsert({
      where: {
        companyId_year_month: {
          companyId: id,
          year: safeYear,
          month: safeMonth,
        },
      },
      create: {
        companyId: id,
        year: safeYear,
        month: safeMonth,
        amount: safeAmount,
        paidDate: paidDate ? new Date(paidDate) : new Date(),
        proofDocumentUrl: proofUrl || undefined,
        status: 'paid',
        notes: notes || undefined,
      },
      update: {
        amount: safeAmount,
        paidDate: paidDate ? new Date(paidDate) : new Date(),
        ...(req.file && { proofDocumentUrl: proofUrl }),
        ...(notes !== undefined && { notes }),
        status: 'paid',
      },
    });

    // Update company's lastPaymentDate to the most recent paid month
    const latestPayment = await prisma.payment.findFirst({
      where: { companyId: id, status: 'paid' },
      orderBy: [{ year: 'desc' }, { month: 'desc' }],
    });

    if (latestPayment) {
      const lastDate = new Date(latestPayment.year, latestPayment.month - 1, 1); // First day of the month
      await prisma.company.update({
        where: { id },
        data: { lastPaymentDate: lastDate },
      });
    }

    return res.status(201).json({ success: true, payment });
  } catch (err: any) {
    console.error('Erro ao salvar pagamento:', err);
    return res.status(500).json({ error: 'Erro ao salvar pagamento.' });
  }
});

// =================== AUTH ===================

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'E-mail e senha são obrigatórios.' });
  }

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  const expiresInMs = 8 * 60 * 60 * 1000;
  const expiresAt = Date.now() + expiresInMs;

  try {
    const dbUser = await prisma.user.findUnique({ where: { email: email.trim().toLowerCase() } });
    if (!dbUser || dbUser.password !== password) {
      return res.status(401).json({ error: 'Credenciais inválidas. Verifique seu e-mail e senha.' });
    }

    if (dbUser.status === 'inactive') {
      return res.status(403).json({ error: 'Conta desativada. Entre em contato com um administrador.' });
    }

    await prisma.user.update({ where: { id: dbUser.id }, data: { lastLogin: new Date() } }).catch(() => {});
    await addAuditLog(dbUser.id, dbUser.name, dbUser.role, 'Login Realizado', `Sessão autenticada via e-mail: ${dbUser.email}`).catch(() => {});

    const token = `fmt_${dbUser.id}_${expiresAt}`;
    return res.json({
      user: mapPrismaUser({ ...dbUser, lastLogin: new Date() }),
      token,
      expiresAt,
    });
  } catch (err) {
    console.error('Erro no login via banco:', err);
    return res.status(500).json({ error: 'Erro ao autenticar no banco de dados.' });
  }
});

app.get('/api/auth/me', async (req, res) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Token de sessão não fornecido.' });
  }

  const token = authHeader.split(' ')[1];
  const parts = token.split('_');

  if (parts.length < 3 || parts[0] !== 'fmt') {
    return res.status(401).json({ error: 'Token com formato inválido.' });
  }

  const userId = parts[1];
  const expiresAt = Number(parts[2]);

  if (Date.now() > expiresAt) {
    return res.status(401).json({ error: 'Sessão expirada. Por favor, faça login novamente.' });
  }

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  try {
    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.status === 'inactive') {
      return res.status(401).json({ error: 'Usuário inválido ou inativo.' });
    }
    return res.json({ user: mapPrismaUser(user), expiresAt });
  } catch (err) {
    return res.status(500).json({ error: 'Erro ao validar token de sessão.' });
  }
});

app.post('/api/auth/recover-password', async (req, res) => {
  const { email } = req.body;

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  const dbUser = await prisma.user.findUnique({ where: { email: (email || '').toLowerCase() } });
  if (!dbUser) return res.status(404).json({ error: 'Nenhum usuário cadastrado com este e-mail.' });

  const user = mapPrismaUser(dbUser);
  const token = Math.floor(100000 + Math.random() * 900000).toString();
  passwordResetTokens[token] = { email: user.email, expires: Date.now() + 15 * 60 * 1000 };

  await prisma.notification.create({
    data: {
      recipient: user.email,
      subject: '🔑 Código para Recuperação de Senha - Sistema de EPIs',
      body: `Olá ${user.name},\n\nRecebemos uma solicitação de redefinição de senha para sua conta.\n\nSeu código de verificação é: ${token}\nEste código é válido por 15 minutos.\n\nSe você não solicitou a alteração, ignore esta mensagem.`,
      type: 'general',
      read: false,
    },
  });

  await addAuditLog(user.id, user.name, user.role, 'Solicitação de Recuperação de Senha', `Código de recuperação gerado para ${user.email}`);

  return res.json({
    success: true,
    message: 'E-mail de recuperação enviado! Verifique seu código na central de notificações.',
    tokenDemo: token,
  });
});

app.post('/api/auth/reset-password', async (req, res) => {
  const { token, newPassword } = req.body;
  const tokenData = passwordResetTokens[token];
  if (!tokenData || tokenData.expires < Date.now()) return res.status(400).json({ error: 'Código de recuperação inválido ou expirado.' });

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  const dbUser = await prisma.user.findUnique({ where: { email: tokenData.email } });
  if (!dbUser) return res.status(404).json({ error: 'Usuário não encontrado.' });

  await prisma.user.update({ where: { id: dbUser.id }, data: { password: newPassword } });
  await addAuditLog(dbUser.id, dbUser.name, dbUser.role, 'Senha Redefinida', 'Senha alterada com sucesso via código de verificação.');
  delete passwordResetTokens[token];
  return res.json({ success: true, message: 'Senha redefinida com sucesso! Você já pode realizar o login.' });
});

// =================== USERS ===================

app.get('/api/users', async (req, res) => {
  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Token de sessão não fornecido.' });

  const parts = token.split('_');
  if (parts.length < 3 || parts[0] !== 'fmt') return res.status(401).json({ error: 'Token inválido.' });

  const currentUserId = parts[1];

  try {
    const currentUser = await prisma.user.findUnique({ where: { id: currentUserId } });
    if (!currentUser) return res.status(401).json({ error: 'Usuário não encontrado.' });
    if (!canManageCompanyAccess(currentUser.role)) return res.status(403).json({ error: 'Acesso negado.' });

    const dbUsers = await prisma.user.findMany({
      orderBy: { createdAt: 'desc' },
      include: { businessUnit: true },
    });
    return res.json(dbUsers.map(mapPrismaUser));
  } catch (err) {
    console.error('Erro ao buscar usuários:', err);
    return res.status(500).json({ error: 'Erro ao buscar usuários do banco.' });
  }
});

app.post('/api/users', async (req, res) => {
  const { name, email, role, department, businessUnitId } = req.body;
  if (!name || !email || !role) return res.status(400).json({ error: 'Nome, e-mail e perfil de acesso são obrigatórios.' });

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Token de sessão não fornecido.' });

  const parts = token.split('_');
  if (parts.length < 3 || parts[0] !== 'fmt') return res.status(401).json({ error: 'Token inválido.' });

  const currentUserId = parts[1];

  try {
    const currentUser = await prisma.user.findUnique({ where: { id: currentUserId } });
    if (!currentUser) return res.status(401).json({ error: 'Usuário não encontrado.' });
    if (!canManageCompanyAccess(currentUser.role)) return res.status(403).json({ error: 'Acesso negado.' });
    if (currentUser.role === 'admin' && role === 'dono') return res.status(403).json({ error: 'O administrador não pode criar outro dono da conta.' });

    const existing = await prisma.user.findUnique({ where: { email: email.toLowerCase() } });
    if (existing) return res.status(400).json({ error: 'Já existe um usuário cadastrado com este e-mail.' });

    const newUser = await prisma.user.create({
      data: {
        name,
        email: email.toLowerCase(),
        password: 'formulaplus',
        role,
        status: 'active',
        department: department || 'Operacional',
        businessUnitId: businessUnitId || null,
      },
    });
    await addAuditLog(currentUser.id, currentUser.name, currentUser.role, 'Novo Usuário Criado', `Criado usuário ${name} (${email}) com perfil ${role}.`);
    return res.status(201).json(mapPrismaUser(newUser));
  } catch (err) {
    console.error('Erro ao criar usuário:', err);
    return res.status(500).json({ error: 'Erro ao criar usuário no banco.' });
  }
});

app.put('/api/users/:id', async (req, res) => {
  const { id } = req.params;
  const { name, email, role, status, department, businessUnitId, alertEmail } = req.body;

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Token de sessão não fornecido.' });

  const parts = token.split('_');
  if (parts.length < 3 || parts[0] !== 'fmt') return res.status(401).json({ error: 'Token inválido.' });

  const currentUserId = parts[1];

  try {
    const currentUser = await prisma.user.findUnique({ where: { id: currentUserId } });
    if (!currentUser) return res.status(401).json({ error: 'Usuário não encontrado.' });
    
    // Allow users to update their own alertEmail
    const isUpdatingSelf = currentUserId === id;
    if (!isUpdatingSelf && !canManageCompanyAccess(currentUser.role)) {
      return res.status(403).json({ error: 'Acesso negado.' });
    }

    const targetUser = await prisma.user.findUnique({ where: { id } });
    if (targetUser?.role === 'dono' && currentUser.role !== 'dono' && !isUpdatingSelf) {
      return res.status(403).json({ error: 'O administrador não pode editar ou remover o dono da conta.' });
    }

    const normalizedRole = currentUser.role === 'admin' && role === 'dono' ? undefined : role;
    if (currentUser.role === 'admin' && role === 'dono') {
      return res.status(403).json({ error: 'O administrador não pode elevar outro usuário a dono da conta.' });
    }

    const updated = await prisma.user.update({
      where: { id },
      data: {
        ...(name && { name }),
        ...(email && { email: email.toLowerCase() }),
        ...(normalizedRole && { role: normalizedRole }),
        ...(status && { status }),
        ...(department !== undefined && { department }),
        ...(businessUnitId !== undefined && { businessUnitId: businessUnitId === '' ? null : businessUnitId }),
        ...(alertEmail !== undefined && { alertEmail: alertEmail ? alertEmail.toLowerCase() : null }),
      },
    });
    await addAuditLog(currentUser.id, currentUser.name, currentUser.role, 'Usuário Atualizado', `Atualizadas informações do usuário ${updated.name} (${updated.email}).`);
    return res.json(mapPrismaUser(updated));
  } catch (err: any) {
    if (err?.code === 'P2025') return res.status(404).json({ error: 'Usuário não encontrado.' });
    console.error('Erro ao atualizar usuário:', err);
    return res.status(500).json({ error: 'Erro ao atualizar usuário no banco.' });
  }
});

app.delete('/api/users/:id', async (req, res) => {
  const { id } = req.params;

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Token de sessão não fornecido.' });

  const parts = token.split('_');
  if (parts.length < 3 || parts[0] !== 'fmt') return res.status(401).json({ error: 'Token inválido.' });

  const currentUserId = parts[1];

  try {
    const currentUser = await prisma.user.findUnique({ where: { id: currentUserId } });
    if (!currentUser) return res.status(401).json({ error: 'Usuário não encontrado.' });
    if (!canManageCompanyAccess(currentUser.role)) return res.status(403).json({ error: 'Acesso negado.' });

    const targetUser = await prisma.user.findUnique({ where: { id } });
    if (targetUser?.role === 'dono' && currentUser.role !== 'dono') {
      return res.status(403).json({ error: 'O administrador não pode editar ou remover o dono da conta.' });
    }

    const deleted = await prisma.user.delete({ where: { id } });
    await addAuditLog(currentUser.id, currentUser.name, currentUser.role, 'Usuário Excluído', `Removido usuário ${deleted.name} (${deleted.email}).`);
    return res.json({ success: true, message: 'Usuário excluído com sucesso.' });
  } catch (err: any) {
    if (err?.code === 'P2025') return res.status(404).json({ error: 'Usuário não encontrado.' });
    return res.status(500).json({ error: 'Erro ao excluir usuário do banco.' });
  }
});

// =================== EPIs ===================

app.get('/api/epis', async (_req, res) => {
  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  try {
    const dbEpis = await prisma.ePI.findMany({ orderBy: { createdAt: 'desc' } });
    
    // ✅ Verifica CA vencido para cada EPI (apenas uma vez)
    for (const epi of dbEpis) {
      if (epi.caNumber && epi.caValidade) {
        const today = new Date();
        const caExpiryDate = new Date(epi.caValidade);
        if (caExpiryDate <= today && !epi.caExpirationAlertSent) {
          // CA está vencido e alerta ainda não foi enviado
          await triggerCAExpirationAlert(epi as any);
        }
      }
    }
    
    return res.json(dbEpis.map(mapPrismaEPI));
  } catch (err) {
    console.error('Erro ao buscar EPIs:', err);
    return res.status(500).json({ error: 'Erro ao buscar EPIs do banco.' });
  }
});

app.post('/api/epis', async (req, res) => {
  const { code, name, category, unit, currentQty, minQty, location, manufacturer, caNumber, caValidade, notes, userId, userName, userRole, businessUnitId } = req.body;
  if (!name || !category || !unit) return res.status(400).json({ error: 'Nome, categoria e unidade de medida são obrigatórios.' });

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  const initialQty = Number(currentQty) || 0;
  const minimumQty = Number(minQty) || 0;
  const status = getEPIStatus(initialQty, minimumQty);

  try {
    let autoCode = code?.trim();
    
    // Verifica se o código fornecido pelo usuário já existe
    if (autoCode) {
      const existingCode = await prisma.ePI.findUnique({ where: { code: autoCode } });
      if (existingCode) {
        return res.status(400).json({ error: `O código "${autoCode}" já existe no sistema. Por favor, use um código diferente.` });
      }
    } else {
      // Gera um código único automaticamente se não foi fornecido
      let suffix = 1;
      let isUnique = false;
      while (!isUnique) {
        const generated = `EPI-${suffix.toString().padStart(3, '0')}`;
        const existing = await prisma.ePI.findUnique({ where: { code: generated } });
        if (!existing) {
          autoCode = generated;
          isUnique = true;
        } else {
          suffix++;
        }
      }
    }

    const newEpi = await prisma.ePI.create({
      data: {
        code: autoCode,
        name,
        category,
        unit,
        currentQty: initialQty,
        minQty: minimumQty,
        location: location || 'Armazém Central',
        manufacturer: manufacturer || null,
        caNumber: caNumber || null,
        caValidade: caValidade ? new Date(caValidade) : null,
        caStatus: computeCaStatus(caNumber, caValidade ? new Date(caValidade) : null),
        notes: notes || null,
        status: mapEPIStatusToDb(status),
        businessUnitId: businessUnitId || null,
      },
    });

    const mappedEpi = mapPrismaEPI(newEpi);
    await addAuditLog(userId || 'admin', userName || 'Usuário', userRole || 'admin', 'Cadastro de Novo EPI', `Cadastrado EPI ${newEpi.name} (${newEpi.code}) com estoque inicial de ${initialQty} ${newEpi.unit}.`);

    if (status !== 'normal') await triggerEmailNotification(mappedEpi, initialQty + 1);
    return res.status(201).json(mappedEpi);
  } catch (err: any) {
    if (err?.code === 'P2002') {
      const field = err?.meta?.target?.[0] || 'código';
      return res.status(400).json({ error: `Erro de duplicação: um EPI com este ${field} já existe. Use um valor diferente.` });
    }
    console.error('Erro ao criar EPI:', err);
    return res.status(500).json({ error: 'Erro ao criar EPI no banco. Verifique os dados e tente novamente.' });
  }
});

app.put('/api/epis/:id', async (req, res) => {
  const { id } = req.params;
  const { code, name, category, unit, currentQty, minQty, location, manufacturer, caNumber, caValidade, notes, userId, userName, userRole, businessUnitId } = req.body;

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  try {
    const existing = await prisma.ePI.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ error: 'EPI não encontrado.' });

    // Valida se o novo código já existe (apenas se o código foi alterado)
    if (code !== undefined && code !== existing.code) {
      const newCode = code.trim();
      const duplicateCode = await prisma.ePI.findUnique({ where: { code: newCode } });
      if (duplicateCode) {
        return res.status(400).json({ error: `O código "${newCode}" já existe no sistema. Por favor, use um código diferente.` });
      }
    }

    const previousQty = existing.currentQty;
    const newCurrentQty = currentQty !== undefined ? Number(currentQty) : existing.currentQty;
    const newMinQty = minQty !== undefined ? Number(minQty) : existing.minQty;
    const newStatus = getEPIStatus(newCurrentQty, newMinQty);

    const caValideData = caValidade ? new Date(caValidade) : null;
    const caNumber_val = caNumber !== undefined ? caNumber : existing.caNumber;
    
    const updated = await prisma.ePI.update({
      where: { id },
      data: {
        ...(code !== undefined && { code }),
        ...(name !== undefined && { name }),
        ...(category !== undefined && { category }),
        ...(unit !== undefined && { unit }),
        currentQty: newCurrentQty,
        minQty: newMinQty,
        ...(location !== undefined && { location }),
        ...(manufacturer !== undefined && { manufacturer }),
        ...(caNumber !== undefined && { caNumber: caNumber || null }),
        ...(caValidade !== undefined && {
          caValidade: caValideData,
          caStatus: computeCaStatus(caNumber_val, caValideData),
          // ✅ Reset alerta de CA se foi renovado (data válida no futuro)
          caExpirationAlertSent: caValideData && caValideData > new Date() ? false : existing.caExpirationAlertSent,
        }),
        ...(notes !== undefined && { notes }),
        status: mapEPIStatusToDb(newStatus),
        ...(businessUnitId !== undefined && { businessUnitId: businessUnitId === '' ? null : businessUnitId }),
      },
    });

    const mappedEpi = mapPrismaEPI(updated);
    await addAuditLog(userId || 'admin', userName || 'Usuário', userRole || 'admin', 'Edição de EPI', `Alteradas configurações do EPI ${updated.name} (${updated.code}). Mínimo: ${updated.minQty}, Qtd: ${updated.currentQty}.`);
    if (newStatus !== 'normal') await triggerEmailNotification(mappedEpi, previousQty);
    return res.json(mappedEpi);
  } catch (err: any) {
    if (err?.code === 'P2025') return res.status(404).json({ error: 'EPI não encontrado.' });
    if (err?.code === 'P2002') {
      const field = err?.meta?.target?.[0] || 'código';
      return res.status(400).json({ error: `Erro de duplicação: um EPI com este ${field} já existe. Use um valor diferente.` });
    }
    console.error('Erro ao atualizar EPI:', err);
    return res.status(500).json({ error: 'Erro ao atualizar EPI no banco. Verifique os dados e tente novamente.' });
  }
});

app.delete('/api/epis/:id', async (req, res) => {
  const { id } = req.params;
  const { userId, userName, userRole } = req.query;

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  try {
    const deleted = await prisma.ePI.delete({ where: { id } });
    await addAuditLog((userId as string) || 'admin', (userName as string) || 'Administrador', (userRole as any) || 'admin', 'Exclusão de EPI', `Excluído o item ${deleted.name} (${deleted.code}) do catálogo.`);
    return res.json({ success: true, message: 'EPI excluído com sucesso.' });
  } catch (err: any) {
    if (err?.code === 'P2025') return res.status(404).json({ error: 'EPI não encontrado.' });
    return res.status(500).json({ error: 'Erro ao excluir EPI do banco.' });
  }
});

// =================== MOVEMENTS ===================

app.get('/api/movements', async (_req, res) => {
  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  try {
    const dbMovements = await prisma.movement.findMany({ orderBy: { date: 'desc' } });
    return res.json(dbMovements.map(mapPrismaMovement));
  } catch (err) {
    console.error('Erro ao buscar movimentos:', err);
    return res.status(500).json({ error: 'Erro ao buscar movimentos do banco.' });
  }
});

app.post('/api/movements', async (req, res) => {
  const {
    epiId,
    type,
    quantity,
    responsibleId,
    responsibleName,
    reason,
    recipient,
    notes,
    businessUnitId,
    // Campos para termo de responsabilidade
    recipientName,
    recipientEmail,
    recipientRole,
    signatureData,
    signedAt,
    termAccepted,
  } = req.body;
  if (!epiId || !type || !quantity || quantity <= 0) return res.status(400).json({ error: 'Produto, tipo de movimentação e quantidade válida são obrigatórios.' });

  if (type === 'saida' && (!termAccepted || !signatureData || !recipientName)) {
    return res.status(400).json({
      error: 'Saída de EPI exige termo aceito, assinatura digital e nome do responsável pelo recebimento.',
    });
  }

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  const numQty = Number(quantity);

  try {
    const epiDb = await prisma.ePI.findUnique({ where: { id: epiId } });
    if (!epiDb) return res.status(404).json({ error: 'EPI selecionado não existe no sistema.' });

    if (type === 'saida' && epiDb.currentQty < numQty) {
      return res.status(400).json({ error: `Estoque insuficiente! Saldo atual de ${epiDb.name}: ${epiDb.currentQty} ${epiDb.unit}. Tentativa de saída: ${numQty} ${epiDb.unit}.` });
    }

    const previousQty = epiDb.currentQty;
    const newQty = type === 'entrada' ? epiDb.currentQty + numQty : epiDb.currentQty - numQty;
    const newStatus = getEPIStatus(newQty, epiDb.minQty);

    const [newMovement, updatedEpi] = await prisma.$transaction([
      prisma.movement.create({
        data: {
          epiId: epiDb.id,
          epiCode: epiDb.code,
          epiName: epiDb.name,
          type,
          quantity: numQty,
          responsibleId: responsibleId || null,
          responsibleName: responsibleName || 'Operador do Sistema',
          reason: reason || (type === 'entrada' ? 'Reposição de Estoque' : 'Entrega para Setor'),
          recipient: recipient || (type === 'entrada' ? 'Almoxarifado' : 'Equipe Operacional'),
          notes: notes || null,
          businessUnitId: businessUnitId || null,
          // Campos para termo de responsabilidade
          recipientName: recipientName || null,
          recipientEmail: recipientEmail || null,
          recipientRole: recipientRole || null,
          signatureData: signatureData || null,
          signedAt: signedAt ? new Date(signedAt) : null,
          termAccepted: termAccepted ?? false,
        },
      }),
      prisma.ePI.update({
        where: { id: epiId },
        data: {
          currentQty: newQty,
          status: mapEPIStatusToDb(newStatus),
          // ✅ Reset alerta de estoque baixo se reabastecimento levou acima do mínimo
          ...(type === 'entrada' && newQty > epiDb.minQty ? { lowStockAlertSent: false } : {}),
        },
      }),
    ]);

    const mappedMovement = mapPrismaMovement(newMovement);
    const mappedEpi = mapPrismaEPI(updatedEpi);

    const actionText = type === 'entrada' ? 'Entrada de Estoque' : 'Saída de Estoque';
    const detailText = `${type.toUpperCase()}: ${numQty} ${updatedEpi.unit} de ${updatedEpi.name} (${updatedEpi.code}). Saldo atualizado para: ${newQty} ${updatedEpi.unit}.${termAccepted ? ' [COM TERMO ASSINADO]' : ''}`;
    await addAuditLog(responsibleId || 'user', responsibleName || 'Usuário', 'operador', actionText, detailText);

    await triggerEmailNotification(mappedEpi, previousQty);

    return res.status(201).json({ movement: mappedMovement, updatedEpi: mappedEpi });
  } catch (err) {
    console.error('Erro ao criar movimento:', err);
    return res.status(500).json({ error: 'Erro ao registrar movimentação no banco.' });
  }
});

// =================== FACILITY / CLEANING CHECKLISTS ===================

app.get('/api/facility-checklists/templates', async (_req, res) => {
  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  try {
    const templates = await prisma.facilityChecklistTemplate.findMany({
      orderBy: { createdAt: 'desc' },
      include: { items: true },
    });
    return res.json(templates.map(mapPrismaFacilityChecklistTemplate));
  } catch (err) {
    console.error('Erro ao buscar templates de facility checklist:', err);
    return res.status(500).json({ error: 'Erro ao buscar checklists de facilities.' });
  }
});

app.post('/api/facility-checklists/templates', async (req, res) => {
  const { name, description, companyId, createdByUserId, items } = req.body;

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'O nome do checklist é obrigatório.' });
  }

  const normalizedItems = Array.isArray(items) ? items : [];

  try {
    const template = await prisma.facilityChecklistTemplate.create({
      data: {
        name: name.trim(),
        description: description || null,
        companyId: companyId || null,
        createdByUserId: createdByUserId || null,
        isActive: true,
        items: {
          create: normalizedItems.map((item: any) => ({
            title: (item.title || 'Item do checklist').trim(),
            roomName: item.roomName || null,
            description: item.description || null,
            type: item.type === 'nonconformity' ? 'nonconformity' : 'check',
            isCritical: Boolean(item.isCritical),
          })),
        },
      },
      include: { items: true },
    });

    return res.status(201).json(mapPrismaFacilityChecklistTemplate(template));
  } catch (err) {
    console.error('Erro ao criar template de facility checklist:', err);
    return res.status(500).json({ error: 'Erro ao criar checklist de facilities.' });
  }
});

app.get('/api/facility-checklists/sessions', async (_req, res) => {
  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  try {
    const sessions = await prisma.facilityChecklistSession.findMany({
      orderBy: { createdAt: 'desc' },
      include: { template: { include: { items: true } }, signatures: true },
    });
    return res.json(sessions.map(mapPrismaFacilityChecklistSession));
  } catch (err) {
    console.error('Erro ao buscar sessões de facility checklist:', err);
    return res.status(500).json({ error: 'Erro ao buscar sessões de facilities.' });
  }
});

app.post('/api/facility-checklists/sessions', async (req, res) => {
  const {
    templateId,
    roomName,
    mode,
    assigneeName,
    collaboratorsText,
    notes,
    companyId,
    createdByUserId,
    createdByName,
    generatedFromItemId,
  } = req.body;

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  if (!templateId || !roomName || typeof roomName !== 'string' || !roomName.trim()) {
    return res.status(400).json({ error: 'Checklist, ambiente e sala são obrigatórios.' });
  }

  try {
    const template = await prisma.facilityChecklistTemplate.findUnique({ where: { id: templateId } });
    if (!template) {
      return res.status(404).json({ error: 'Checklist não encontrado.' });
    }

    const session = await prisma.facilityChecklistSession.create({
      data: {
        templateId,
        companyId: companyId || null,
        createdByUserId: createdByUserId || null,
        createdByName: createdByName || null,
        assigneeName: assigneeName || null,
        collaboratorsText: collaboratorsText || null,
        roomName: roomName.trim(),
        mode: mode === 'collective' ? 'collective' : 'individual',
        notes: notes || null,
        status: 'open',
        generatedFromItemId: generatedFromItemId || null,
      },
      include: { template: { include: { items: true } }, signatures: true },
    });

    return res.status(201).json(mapPrismaFacilityChecklistSession(session));
  } catch (err) {
    console.error('Erro ao criar sessão de facility checklist:', err);
    return res.status(500).json({ error: 'Erro ao criar sessão de facilities.' });
  }
});

app.post('/api/facility-checklists/sessions/:id/signatures', async (req, res) => {
  const { id } = req.params;
  const { roomName, signerName, signatureData, signerId } = req.body;

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  if (!signatureData || !signerName || typeof signerName !== 'string' || !signerName.trim()) {
    return res.status(400).json({ error: 'Assinatura e nome do responsável são obrigatórios.' });
  }

  try {
    const session = await prisma.facilityChecklistSession.findUnique({ where: { id }, include: { signatures: true } });
    if (!session) {
      return res.status(404).json({ error: 'Sessão não encontrada.' });
    }

    const createdSignature = await prisma.facilityChecklistSignature.create({
      data: {
        sessionId: id,
        roomName: roomName || session.roomName,
        signerId: signerId || null,
        signerName: signerName.trim(),
        signatureData,
      },
    });

    const updatedSession = await prisma.facilityChecklistSession.update({
      where: { id },
      data: { status: 'completed' },
      include: { template: { include: { items: true } }, signatures: true },
    });

    return res.status(201).json({
      signature: mapPrismaFacilityChecklistSignature(createdSignature),
      session: mapPrismaFacilityChecklistSession(updatedSession),
    });
  } catch (err) {
    console.error('Erro ao salvar assinatura de facility checklist:', err);
    return res.status(500).json({ error: 'Erro ao registrar assinatura do ambiente.' });
  }
});

// =================== MAINTENANCE ===================

app.get('/api/maintenance/categories', async (_req, res) => {
  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  try {
    const categories = await prisma.maintenanceCategory.findMany({ orderBy: { createdAt: 'desc' } });
    return res.json(categories);
  } catch (err) {
    console.error('Erro ao buscar categorias de manutenção:', err);
    return res.status(500).json({ error: 'Erro ao buscar categorias de manutenção.' });
  }
});

app.post('/api/maintenance/categories', async (req, res) => {
  const { name, description, companyId } = req.body;

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'Nome da categoria é obrigatório.' });
  }

  try {
    const created = await prisma.maintenanceCategory.create({
      data: {
        name: name.trim(),
        description: description || null,
        companyId: companyId || null,
      },
    });
    return res.status(201).json(created);
  } catch (err) {
    console.error('Erro ao criar categoria de manutenção:', err);
    return res.status(500).json({ error: 'Erro ao criar categoria de manutenção.' });
  }
});

app.get('/api/maintenance/equipment', async (_req, res) => {
  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  try {
    const equipments = await prisma.maintenanceEquipment.findMany({
      orderBy: { createdAt: 'desc' },
      include: { category: true },
    });
    return res.json(equipments.map(mapPrismaMaintenanceEquipment));
  } catch (err) {
    console.error('Erro ao buscar equipamentos de manutenção:', err);
    return res.status(500).json({ error: 'Erro ao buscar equipamentos de manutenção.' });
  }
});

app.post('/api/maintenance/equipment', async (req, res) => {
  const { name, code, categoryId, companyId, location, serialNumber, manufacturer, status, installDate, lastPreventiveDate, nextPreventiveDate } = req.body;

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  if (!name || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ error: 'Nome do equipamento é obrigatório.' });
  }

  try {
    const created = await prisma.maintenanceEquipment.create({
      data: {
        name: name.trim(),
        code: code || null,
        categoryId: categoryId || null,
        companyId: companyId || null,
        location: location || null,
        serialNumber: serialNumber || null,
        manufacturer: manufacturer || null,
        status: status || 'operating',
        installDate: installDate ? new Date(installDate) : null,
        lastPreventiveDate: lastPreventiveDate ? new Date(lastPreventiveDate) : null,
        nextPreventiveDate: nextPreventiveDate ? new Date(nextPreventiveDate) : null,
      },
      include: { category: true },
    });
    return res.status(201).json(mapPrismaMaintenanceEquipment(created));
  } catch (err) {
    console.error('Erro ao criar equipamento de manutenção:', err);
    return res.status(500).json({ error: 'Erro ao criar equipamento de manutenção.' });
  }
});

app.get('/api/maintenance/work-orders', async (_req, res) => {
  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  try {
    const workOrders = await prisma.maintenanceWorkOrder.findMany({
      orderBy: { createdAt: 'desc' },
      include: { equipment: true },
    });
    return res.json(workOrders.map(mapPrismaMaintenanceWorkOrder));
  } catch (err) {
    console.error('Erro ao buscar ordens de serviço:', err);
    return res.status(500).json({ error: 'Erro ao buscar ordens de serviço.' });
  }
});

app.post('/api/maintenance/work-orders', async (req, res) => {
  const { equipmentId, title, description, detailedDescription, priority, problemType, evidenceUrl, evidenceNotes, preventiveMaintenance, createdByUserId, assignedToUserId, dueAt, status } = req.body;

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  if (!title || !description) {
    return res.status(400).json({ error: 'Título e descrição do problema são obrigatórios.' });
  }

  try {
    const created = await prisma.maintenanceWorkOrder.create({
      data: {
        equipmentId: equipmentId || null,
        title: String(title).trim(),
        description: String(description).trim(),
        detailedDescription: detailedDescription || null,
        priority: priority || 'medium',
        status: status || 'open',
        problemType: problemType || 'fault',
        evidenceUrl: evidenceUrl || null,
        evidenceNotes: evidenceNotes || null,
        preventiveMaintenance: Boolean(preventiveMaintenance),
        createdByUserId: createdByUserId || null,
        assignedToUserId: assignedToUserId || null,
        dueAt: dueAt ? new Date(dueAt) : null,
      },
      include: { equipment: true },
    });

    const createdWorkOrder = mapPrismaMaintenanceWorkOrder(created);

    if (createdWorkOrder.preventiveMaintenance || createdWorkOrder.priority === 'critical' || createdWorkOrder.priority === 'high') {
      const equipment = created.equipmentId
        ? await prisma.maintenanceEquipment.findUnique({ where: { id: created.equipmentId }, include: { company: true } }).catch(() => null)
        : null;

      await prisma.maintenanceAlert.create({
        data: {
          companyId: equipment?.companyId || null,
          equipmentId: created.equipmentId || null,
          workOrderId: created.id,
          title: `Manutenção ${createdWorkOrder.preventiveMaintenance ? 'preventiva' : 'urgente'}`,
          message: createdWorkOrder.preventiveMaintenance
            ? `A manutenção preventiva para ${createdWorkOrder.title} foi agendada.`
            : `A ordem de serviço ${createdWorkOrder.title} exige atenção imediata.`,
          type: createdWorkOrder.preventiveMaintenance ? 'preventive' : 'priority',
          status: 'open',
        },
      }).catch(() => undefined);

      await triggerMaintenanceAlertEmail({
        title: createdWorkOrder.title,
        message: createdWorkOrder.preventiveMaintenance
          ? 'Há uma manutenção preventiva cadastrada e aguardando atenção.'
          : 'Uma ordem de serviço com prioridade alta foi criada no sistema.',
        equipmentName: createdWorkOrder.equipmentName || equipment?.name || null,
        companyId: equipment?.companyId || null,
      }).catch(() => undefined);
    }

    return res.status(201).json(createdWorkOrder);
  } catch (err) {
    console.error('Erro ao criar ordem de serviço:', err);
    return res.status(500).json({ error: 'Erro ao criar ordem de serviço.' });
  }
});

app.put('/api/maintenance/work-orders/:id', async (req, res) => {
  const { id } = req.params;
  const { status, priority, evidenceUrl, evidenceNotes, resolvedAt, assignedToUserId } = req.body;

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  try {
    const updated = await prisma.maintenanceWorkOrder.update({
      where: { id },
      data: {
        status: status || undefined,
        priority: priority || undefined,
        evidenceUrl: evidenceUrl !== undefined ? (evidenceUrl || null) : undefined,
        evidenceNotes: evidenceNotes !== undefined ? (evidenceNotes || null) : undefined,
        resolvedAt: resolvedAt ? new Date(resolvedAt) : undefined,
        assignedToUserId: assignedToUserId !== undefined ? (assignedToUserId || null) : undefined,
      },
      include: { equipment: true },
    });

    const mapped = mapPrismaMaintenanceWorkOrder(updated);
    return res.json(mapped);
  } catch (err) {
    console.error('Erro ao atualizar ordem de serviço:', err);
    return res.status(500).json({ error: 'Erro ao atualizar ordem de serviço.' });
  }
});

app.get('/api/maintenance/alerts', async (_req, res) => {
  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  try {
    const alerts = await prisma.maintenanceAlert.findMany({ orderBy: { createdAt: 'desc' } });
    return res.json(alerts.map(mapPrismaMaintenanceAlert));
  } catch (err) {
    console.error('Erro ao buscar alertas de manutenção:', err);
    return res.status(500).json({ error: 'Erro ao buscar alertas de manutenção.' });
  }
});

app.post('/api/maintenance/alerts', async (req, res) => {
  const { companyId, equipmentId, workOrderId, title, message, type, status } = req.body;

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  if (!title || !message) {
    return res.status(400).json({ error: 'Título e mensagem do alerta são obrigatórios.' });
  }

  try {
    const created = await prisma.maintenanceAlert.create({
      data: {
        companyId: companyId || null,
        equipmentId: equipmentId || null,
        workOrderId: workOrderId || null,
        title: String(title).trim(),
        message: String(message).trim(),
        type: type || 'preventive',
        status: status || 'open',
      },
    });

    return res.status(201).json(mapPrismaMaintenanceAlert(created));
  } catch (err) {
    console.error('Erro ao criar alerta de manutenção:', err);
    return res.status(500).json({ error: 'Erro ao criar alerta de manutenção.' });
  }
});

app.get('/api/maintenance/dashboard', async (_req, res) => {
  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  try {
    const [totalMonitored, openOrders, resolvedOrders, preventiveDue, alertCount] = await Promise.all([
      prisma.maintenanceEquipment.count(),
      prisma.maintenanceWorkOrder.count({ where: { status: { in: ['open', 'in_progress', 'waiting_parts', 'monitoring'] } } }),
      prisma.maintenanceWorkOrder.count({ where: { status: 'resolved' } }),
      prisma.maintenanceEquipment.count({ where: { nextPreventiveDate: { lte: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) } } }),
      prisma.maintenanceAlert.count({ where: { status: 'open' } }),
    ]);

    const tmaHours = Math.round((openOrders + resolvedOrders) > 0 ? ((resolvedOrders * 24) / Math.max(openOrders + resolvedOrders, 1)) : 0);

    return res.json({
      totalMonitored,
      openOrders,
      resolvedOrders,
      preventiveDue: preventiveDue + alertCount,
      tmaHours,
      tmaDays: Math.max(1, Math.round(tmaHours / 24)),
    });
  } catch (err) {
    console.error('Erro ao gerar dashboard de manutenção:', err);
    return res.status(500).json({ error: 'Erro ao gerar dashboard de manutenção.' });
  }
});

// =================== NOTIFICATIONS ===================

app.get('/api/notifications', async (_req, res) => {
  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  try {
    const dbNotifs = await prisma.notification.findMany({ orderBy: { timestamp: 'desc' } });
    return res.json(dbNotifs.map(mapPrismaNotification));
  } catch (err) {
    console.error('Erro ao buscar notificações:', err);
    return res.status(500).json({ error: 'Erro ao buscar notificações do banco.' });
  }
});

app.post('/api/notifications/mark-read', async (req, res) => {
  const { id } = req.body;

  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  try {
    if (id) {
      await prisma.notification.update({ where: { id }, data: { read: true } });
    } else {
      await prisma.notification.updateMany({ data: { read: true } });
    }
    return res.json({ success: true });
  } catch (err) {
    console.error('Erro ao marcar notificação como lida:', err);
    return res.status(500).json({ error: 'Erro ao atualizar notificação.' });
  }
});

// =================== AUDIT LOGS ===================

app.get('/api/logs', async (req, res) => {
  if (!useDatabase || !prisma) {
    return res.status(503).json({ error: 'Banco de dados não configurado.' });
  }

  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null;

  try {
    const allLogs = await prisma.auditLog.findMany({ orderBy: { timestamp: 'desc' } });

    if (!token) {
      return res.json(allLogs.map(mapPrismaLog));
    }

    const parts = token.split('_');
    if (parts.length < 3 || parts[0] !== 'fmt') {
      return res.json(allLogs.map(mapPrismaLog));
    }

    const userId = parts[1];
    const currentUser = await prisma.user.findUnique({
      where: { id: userId },
      include: { businessUnit: { include: { company: true } } },
    });

    if (!currentUser || currentUser.status === 'inactive') {
      return res.status(401).json({ error: 'Usuário inválido ou inativo.' });
    }

    const isMaster = ['mateusangeljr@gmail.com', 'admin@epi.com'].includes((currentUser.email || '').toLowerCase());
    if (isMaster) {
      return res.json(allLogs.map(mapPrismaLog));
    }

    const companyId = currentUser.businessUnit?.companyId;
    if (!companyId) {
      return res.json([]);
    }

    const companyUnits = await prisma.businessUnit.findMany({
      where: { companyId },
      select: { id: true },
    });

    const companyUnitIds = companyUnits.map((unit) => unit.id);
    const companyUsers = await prisma.user.findMany({
      where: { businessUnitId: { in: companyUnitIds } },
      select: { id: true },
    });

    const companyUserIds = new Set(companyUsers.map((user) => user.id));
    const filteredLogs = allLogs.filter((log) => log.userId && companyUserIds.has(log.userId));

    return res.json(filteredLogs.map(mapPrismaLog));
  } catch (err) {
    console.error('Erro ao buscar logs:', err);
    return res.status(500).json({ error: 'Erro ao buscar logs do banco.' });
  }
});

// =================== VITE SERVER ===================

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      root: path.resolve(__dirname, '../frontend'),
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, '../dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`\n🚀 Server running on http://localhost:${PORT}`);
    console.log(`📊 API Status: http://localhost:${PORT}/api/database-status`);
    console.log(`🗄️  Database: ${useDatabase ? 'PostgreSQL (Supabase)' : 'In-Memory (Modo Demo)'}\n`);
  });
}

if (!process.env.VERCEL) {
  startServer();
}

export default app;
