const express = require('express');
const { Pool } = require('pg');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const cors = require('cors');
const rateLimit = require('express-rate-limit');

const app = express();
app.set('trust proxy', 1);

app.use(cors({
    origin: [
        'https://axiomsoft.com.br',
        'https://www.axiomsoft.com.br',
        'http://localhost:5173',
        'http://localhost:5174',
        'http://localhost:3000',
    ],
    credentials: true,
    allowedHeaders: ['Content-Type', 'Authorization', 'x-senha'],
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
}));
app.use(express.json());

const SENHA_ADMIN = process.env.SENHA_ADMIN || 'MINHA_SENHA_123';

// Rate limit no login (evita brute force)
const loginLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,   // 15 minutos
    max: 5,                      // 5 tentativas por IP
    message: { erro: 'Muitas tentativas de login. Aguarde 15 minutos.' }
});

// =============================================
// CONEXÃO COM O BANCO POSTGRESQL
// =============================================
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

// Testar conexão
pool.connect((err, client, release) => {
    if (err) {
        console.error('❌ Erro ao conectar ao PostgreSQL:', err.message);
    } else {
        console.log('✅ Conectado ao PostgreSQL no Neon');
        release();
    }
});

// =============================================
// CONFIGURAÇÃO PADRÃO DE JUROS E MULTA
// VÁLIDA PARA TODAS AS EMPRESAS
// =============================================

const CONFIG_ENCARGOS = {
    DATA_INICIO: '2027-01-01',
    MULTA_PERCENTUAL: 2,
    JUROS_MENSAL: 1
};

// =============================================
// FUNÇÕES AUXILIARES
// =============================================
function limparCnpj(cnpj) {
    if (!cnpj) return '';
    // Para CNPJ alfanumérico, mantém letras e números
    // Remove apenas caracteres especiais como . / - 
    return cnpj.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
}

function formatarCnpj(cnpj) {
    const limpo = limparCnpj(cnpj);
    if (limpo.length !== 14) return cnpj;

    // Formata o CNPJ alfanumérico
    // Exemplo: 12ABC34501DE35 -> 12.ABC.345/01DE-35
    const primeiro = limpo.substring(0, 2);
    const segundo = limpo.substring(2, 5);
    const terceiro = limpo.substring(5, 8);
    const quarto = limpo.substring(8, 12);
    const quinto = limpo.substring(12, 14);

    return `${primeiro}.${segundo}.${terceiro}/${quarto}-${quinto}`;
}

async function atualizarEncargosParcelas(codEmp) {
    const result = await pool.query(
        `UPDATE PARCELAS P
         SET
            MULTA = ROUND(
                P.VALOR * $2 / 100.0,
                2
            ),

            JUROS = ROUND(
                P.VALOR * $3 / 100.0 *
                (CURRENT_DATE - P.DATA_VENCIMENTO) / 30.0,
                2
            )

         WHERE P.COD_EMP = $1
           AND P.PAGO = FALSE
           AND P.DATA_VENCIMENTO < CURRENT_DATE
           AND P.DATA_VENCIMENTO >= $4::DATE

           AND EXISTS (
               SELECT 1
               FROM ACEITES_TERMOS A
               JOIN TERMOS_VERSOES T
                 ON T.ID = A.ID_TERMO
               WHERE A.COD_EMP = P.COD_EMP
                 AND A.ACEITO = TRUE
                 AND A.ACEITO_EM::DATE <= P.DATA_VENCIMENTO
                 AND T.DATA_VIGENCIA <= P.DATA_VENCIMENTO
           )

         RETURNING P.NUMERO_PARCELA`,
        [
            codEmp,
            CONFIG_ENCARGOS.MULTA_PERCENTUAL,
            CONFIG_ENCARGOS.JUROS_MENSAL,
            CONFIG_ENCARGOS.DATA_INICIO
        ]
    );

    return result.rowCount;
}

// =============================================
// VALIDAÇÃO DE CNPJ (ALFANUMÉRICO OU NUMÉRICO)
// =============================================
function validarCnpjFormat(cnpj) {
    if (!cnpj) return false;

    // Verifica se tem 14 caracteres após limpeza
    const limpo = limparCnpj(cnpj);
    if (limpo.length !== 14) return false;

    // Verifica se é um CNPJ alfanumérico válido
    // Padrão: 12.ABC.345/01DE-35
    const regex = /^(\d{2})\.([A-Z0-9]{3})\.(\d{3})\/([A-Z0-9]{4})-(\d{2})$/;
    return regex.test(cnpj);
}

// =============================================
// MIDDLEWARE: aceita x-senha OU JWT
// =============================================
function authOuSenha(req, res, next) {
    // 1) x-senha (JavaFX desktop legado)
    if (req.headers['x-senha'] === SENHA_ADMIN) {
        return next();
    }

    // 2) JWT (site web novo)
    const header = req.headers['authorization'];
    if (header && header.startsWith('Bearer ')) {
        try {
            req.user = jwt.verify(header.replace('Bearer ', ''), process.env.JWT_SECRET);
            return next();
        } catch (e) {
            // token inválido, cai no 401 abaixo
        }
    }

    return res.status(401).json({ erro: 'Não autenticado' });
}

// =============================================
// Cadastra uma empresa e informa sua situação atual no sistema.
// ROTA: REGISTRAR EMPRESA
// =============================================

app.post('/registrar', async (req, res) => {
    const {
        cnpj,
        razao_social,
        nome_fantasia,
        email,
        telefone,
        plano,
        valor_mensal,
        tempo_contrato_meses
    } = req.body;

    const cnpjLimpo = limparCnpj(cnpj);
    const cnpjFormatado = formatarCnpj(cnpjLimpo);

    const tempoContrato = tempo_contrato_meses == null || tempo_contrato_meses === ''
        ? null
        : Number(tempo_contrato_meses);

    if (!cnpjLimpo || (!razao_social && !nome_fantasia)) {
        return res.status(400).json({
            erro: 'CNPJ e RAZAO_SOCIAL ou NOME_FANTASIA são obrigatórios'
        });
    }

    if (cnpjLimpo.length !== 14) {
        return res.status(400).json({
            erro: 'CNPJ inválido. O CNPJ deve ter 14 caracteres.'
        });
    }

    if (
        tempoContrato !== null &&
        (!Number.isInteger(tempoContrato) || tempoContrato <= 0)
    ) {
        return res.status(400).json({
            erro: 'Tempo de contrato inválido. Informe os meses.'
        });
    }

    try {
        const result = await pool.query(
            `SELECT COD_EMP, CNPJ, NOME_FANTASIA, BLOQUEADO, ATIVO
             FROM EMPRESAS
             WHERE CNPJ = $1`,
            [cnpjFormatado]
        );

        if (result.rows.length > 0) {
            const empresa = result.rows[0];

            const parcelasResult = await pool.query(
                `SELECT COUNT(*) AS total
                 FROM PARCELAS
                 WHERE COD_EMP = $1
                   AND PAGO = FALSE
                   AND DATA_VENCIMENTO < CURRENT_DATE`,
                [empresa.cod_emp]
            );

            const temPendencia = Number(parcelasResult.rows[0].total) > 0;
            const ativa = empresa.ativo === true;
            const bloqueada = empresa.bloqueado === true;

            const liberado = ativa && !bloqueada && !temPendencia;

            return res.json({
                sucesso: true,
                mensagem: !ativa
                    ? 'Empresa cadastrada, mas está inativa.'
                    : 'Empresa já cadastrada',
                cod_emp: empresa.cod_emp,
                ativo: ativa,
                bloqueado: bloqueada,
                liberado,
                pendente: temPendencia
            });
        }

        const nomeRazaosocial = razao_social || nome_fantasia;
        const nomeFantasiaFinal = nome_fantasia || razao_social;

        const insertResult = await pool.query(
            `INSERT INTO EMPRESAS
             (
                 CNPJ,
                 RAZAO_SOCIAL,
                 NOME_FANTASIA,
                 EMAIL,
                 TELEFONE,
                 PLANO,
                 VALOR_MENSAL,
                 TEMPO_CONTRATO_MESES,
                 DATA_CADASTRO,
                 ATIVO,
                 BLOQUEADO
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), TRUE, TRUE)
             RETURNING COD_EMP`,
            [
                cnpjFormatado,
                nomeRazaosocial,
                nomeFantasiaFinal,
                email || null,
                telefone || null,
                plano || 'AXIOM_START',
                valor_mensal || 130.00,
                tempoContrato
            ]
        );

        const codEmp = insertResult.rows[0].cod_emp;

        console.log(
            `Nova empresa cadastrada: ${cnpjLimpo} - ${nomeFantasiaFinal}`
        );

        return res.json({
            sucesso: true,
            mensagem: 'Empresa cadastrada com sucesso',
            cod_emp: codEmp,
            ativo: true,
            bloqueado: true,
            liberado: false,
            pendente: false
        });

    } catch (error) {
        console.error('Erro ao registrar empresa:', error);

        return res.status(500).json({
            erro: 'Erro interno ao cadastrar empresa'
        });
    }
});


// =============================================
// Atualiza o valor e o vencimento de uma parcela ainda não paga.
// ROTA: EDITAR PARCELA
// =============================================

app.put('/editar-parcela/:cnpj/:numero', authOuSenha, async (req, res) => {
    const cnpj = limparCnpj(req.params.cnpj);
    const cnpjFormatado = formatarCnpj(cnpj);
    const numero = parseInt(req.params.numero);

    const { valor, data_vencimento } = req.body;

    if (
        !Number.isInteger(numero) ||
        !Number.isFinite(Number(valor)) ||
        Number(valor) <= 0 ||
        !data_vencimento ||
        !/^\d{4}-\d{2}-\d{2}$/.test(data_vencimento)
    ) {
        return res.status(400).json({
            erro: 'Informe um valor e uma data de vencimento válidos.'
        });
    }

    try {
        const empresaResult = await pool.query(
            'SELECT COD_EMP FROM EMPRESAS WHERE CNPJ = $1',
            [cnpjFormatado]
        );

        if (empresaResult.rows.length === 0) {
            return res.status(404).json({
                erro: 'Empresa não encontrada.'
            });
        }

        const codEmp = empresaResult.rows[0].cod_emp;

        const result = await pool.query(
            `UPDATE PARCELAS
             SET VALOR = $1,
                 DATA_VENCIMENTO = $2,
                 JUROS = 0,
                 MULTA = 0,
                 STATUS = CASE
                     WHEN $2::DATE < CURRENT_DATE THEN 'ATRASADA'
                     ELSE 'PENDENTE'
                 END
             WHERE COD_EMP = $3
               AND NUMERO_PARCELA = $4
               AND PAGO = FALSE
             RETURNING NUMERO_PARCELA`,
            [Number(valor), data_vencimento, codEmp, numero]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({
                erro: 'Parcela não encontrada ou já paga. Parcelas pagas não podem ser editadas.'
            });
        }

        return res.json({
            sucesso: true,
            mensagem: 'Parcela atualizada com sucesso.'
        });

    } catch (error) {
        console.error('Erro ao editar parcela:', error);

        return res.status(500).json({
            erro: 'Erro ao editar parcela.',
            detalhe: error.message
        });
    }
});

// =============================================
// Consulta se a empresa está ativa, bloqueada ou possui parcelas vencidas.
// ROTA: VERIFICAR SE ESTÁ LIBERADO
// =============================================
app.get('/verificar/:cnpj', async (req, res) => {
    const cnpj = limparCnpj(req.params.cnpj);
    const cnpjFormatado = formatarCnpj(cnpj);

    try {
        const result = await pool.query(
            `SELECT COD_EMP, BLOQUEADO, ATIVO
             FROM EMPRESAS
             WHERE CNPJ = $1`,
            [cnpjFormatado]
        );

        if (result.rows.length === 0) {
            return res.json({
                liberado: false,
                cadastrado: false,
                ativo: false,
                mensagem: 'Empresa não cadastrada'
            });
        }

        const empresa = result.rows[0];

        if (empresa.ativo === false) {
            return res.json({
                liberado: false,
                cadastrado: true,
                ativo: false,
                bloqueado: true,
                motivo: 'EMPRESA_INATIVA',
                mensagem: 'Empresa desativada.'
            });
        }

        const parcelasResult = await pool.query(
            `SELECT COUNT(*) AS total
             FROM PARCELAS
             WHERE COD_EMP = $1
               AND PAGO = FALSE
               AND DATA_VENCIMENTO < CURRENT_DATE`,
            [empresa.cod_emp]
        );

        const temPendencia = Number(parcelasResult.rows[0].total) > 0;
        const bloqueado = empresa.bloqueado === true;

        const liberado = !bloqueado && !temPendencia;

        res.json({
            liberado,
            cadastrado: true,
            ativo: true,
            bloqueado,
            pendente: temPendencia,
            parcelas_vencidas: Number(parcelasResult.rows[0].total)
        });

    } catch (error) {
        console.error('Erro ao verificar:', error);

        res.status(500).json({
            erro: 'Erro ao verificar status'
        });
    }
});

// =============================================
// Lista as empresas cadastradas e um resumo das parcelas de cada uma.
// ROTA: LISTAR TODAS EMPRESAS (ADMIN)
// =============================================


app.get('/empresas', authOuSenha, async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT
                E.COD_EMP AS "COD_EMP",
                E.CNPJ AS "CNPJ",
                E.NOME_FANTASIA AS "NOME_FANTASIA",
                E.RAZAO_SOCIAL AS "RAZAO_SOCIAL",
                E.EMAIL AS "EMAIL",
                E.TELEFONE AS "TELEFONE",
                E.ATIVO AS "ATIVO",
                E.BLOQUEADO AS "BLOQUEADO",
                E.MOTIVO_BLOQUEIO AS "MOTIVO_BLOQUEIO",
                E.PLANO AS "PLANO",
                E.VALOR_MENSAL AS "VALOR_MENSAL",
                E.TEMPO_CONTRATO_MESES AS "TEMPO_CONTRATO_MESES",
                TO_CHAR(E.DATA_CADASTRO, 'DD/MM/YYYY') AS "DATA_CADASTRO",

                COUNT(P.COD_PAR) AS "TOTAL_PARCELAS",

                COUNT(
                    CASE WHEN P.PAGO = TRUE THEN 1 END
                ) AS "TOTAL_PAGAS",

                COUNT(
                    CASE
                        WHEN P.PAGO = FALSE
                         AND P.DATA_VENCIMENTO < CURRENT_DATE
                        THEN 1
                    END
                ) AS "VENCIDAS",

                COUNT(
                    CASE
                        WHEN P.PAGO = FALSE
                         AND P.DATA_VENCIMENTO >= CURRENT_DATE
                        THEN 1
                    END
                ) AS "NAO_VENCIDAS"

            FROM EMPRESAS E

            LEFT JOIN PARCELAS P
                ON E.COD_EMP = P.COD_EMP

            GROUP BY
                E.COD_EMP,
                E.CNPJ,
                E.NOME_FANTASIA,
                E.RAZAO_SOCIAL,
                E.EMAIL,
                E.TELEFONE,
                E.ATIVO,
                E.BLOQUEADO,
                E.MOTIVO_BLOQUEIO,
                E.PLANO,
                E.VALOR_MENSAL,
                E.TEMPO_CONTRATO_MESES,
                E.DATA_CADASTRO

            ORDER BY E.COD_EMP DESC
        `);

        res.json({
            empresas: result.rows
        });

    } catch (error) {
        console.error('Erro ao listar empresas:', error);

        res.status(500).json({
            erro: 'Erro ao listar empresas'
        });
    }
});


// =============================================
// Atualiza os dados cadastrais e comerciais de uma empresa.
// ROTA: EDITAR DADOS DA EMPRESA
// =============================================

app.put('/empresa/:cnpj/dados', authOuSenha, async (req, res) => {

    const cnpj = limparCnpj(req.params.cnpj);
    const cnpjFormatado = formatarCnpj(cnpj);

    const {
        nome_fantasia,
        razao_social,
        email,
        telefone,
        plano,
        valor_mensal,
        tempo_contrato_meses
    } = req.body;

    const tempoContrato = tempo_contrato_meses == null || tempo_contrato_meses === ''
        ? null
        : Number(tempo_contrato_meses);

    if (!nome_fantasia || !razao_social) {
        return res.status(400).json({
            sucesso: false,
            erro: 'Nome fantasia e razão social são obrigatórios.'
        });
    }

    if (
        valor_mensal === undefined ||
        valor_mensal === null ||
        !Number.isFinite(Number(valor_mensal)) ||
        Number(valor_mensal) < 0
    ) {
        return res.status(400).json({
            sucesso: false,
            erro: 'Informe um valor mensal válido.'
        });
    }

    if (
        tempoContrato !== null &&
        (!Number.isInteger(tempoContrato) || tempoContrato <= 0)
    ) {
        return res.status(400).json({
            sucesso: false,
            erro: 'Tempo de contrato inválido. Informe os meses.'
        });
    }

    try {

        const result = await pool.query(
            `UPDATE EMPRESAS
             SET
                NOME_FANTASIA = $1,
                RAZAO_SOCIAL = $2,
                EMAIL = $3,
                TELEFONE = $4,
                PLANO = $5,
                VALOR_MENSAL = $6,
                TEMPO_CONTRATO_MESES = $7
             WHERE CNPJ = $8
             RETURNING
                COD_EMP,
                CNPJ,
                NOME_FANTASIA,
                RAZAO_SOCIAL,
                EMAIL,
                TELEFONE,
                PLANO,
                VALOR_MENSAL,
                TEMPO_CONTRATO_MESES,
                TO_CHAR(DATA_CADASTRO, 'DD/MM/YYYY') AS DATA_CADASTRO,
                ATIVO,
                BLOQUEADO`,
            [
                nome_fantasia.trim(),
                razao_social.trim(),
                email?.trim() || null,
                telefone?.trim() || null,
                plano || 'MENSAL',
                Number(valor_mensal),
                tempoContrato,
                cnpjFormatado
            ]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({
                sucesso: false,
                erro: 'Empresa não encontrada.'
            });
        }

        console.log(`Dados da empresa ${cnpj} atualizados.`);

        return res.json({
            sucesso: true,
            mensagem: 'Dados da empresa atualizados com sucesso.',
            empresa: result.rows[0]
        });

    } catch (error) {

        console.error('Erro ao editar dados da empresa:', error);

        return res.status(500).json({
            sucesso: false,
            erro: 'Erro ao atualizar os dados da empresa.',
            detalhe: error.message
        });
    }
});



// =============================================
// Retorna todas as parcelas vinculadas à empresa informada.
// ROTA: LISTAR PARCELAS DE UMA EMPRESA
// =============================================


app.get('/parcelas/:cnpj', authOuSenha, async (req, res) => {
    const cnpj = limparCnpj(req.params.cnpj);
    const cnpjFormatado = formatarCnpj(cnpj);

    try {
        const empresaResult = await pool.query(
            'SELECT COD_EMP FROM EMPRESAS WHERE CNPJ = $1',
            [cnpjFormatado]
        );

        if (empresaResult.rows.length === 0) {
            return res.status(404).json({
                erro: 'Empresa não encontrada'
            });
        }

        const codEmp = empresaResult.rows[0].cod_emp;

        // Atualiza multa e juros antes de listar
        await atualizarEncargosParcelas(codEmp);

        const parcelasResult = await pool.query(
            `SELECT
                NUMERO_PARCELA AS numero_parcela,
                VALOR::DECIMAL(10,2) AS valor,
                COALESCE(JUROS, 0)::DECIMAL(10,2) AS juros,
                COALESCE(MULTA, 0)::DECIMAL(10,2) AS multa,
                (
                    VALOR + COALESCE(JUROS, 0) + COALESCE(MULTA, 0)
                )::DECIMAL(10,2) AS valor_atualizado,
                DATA_VENCIMENTO AS data_vencimento,
                DATA_PAGAMENTO AS data_pagamento,
                PAGO AS pago,
                FORMA_PAGAMENTO AS forma_pagamento,
                STATUS AS status,
                DESCRICAO AS descricao
             FROM PARCELAS
             WHERE COD_EMP = $1
             ORDER BY NUMERO_PARCELA ASC`,
            [codEmp]
        );

        console.log(`Parcelas encontradas: ${parcelasResult.rows.length}`);

        return res.json({
            parcelas: parcelasResult.rows
        });

    } catch (error) {
        console.error('Erro ao listar parcelas:', error);

        return res.status(500).json({
            erro: 'Erro ao listar parcelas',
            detalhe: error.message
        });
    }
});

// =============================================
// Remove o bloqueio da empresa informada.
// ROTA: LIBERAR EMPRESA
// =============================================

app.post('/liberar/:cnpj', authOuSenha, async (req, res) => {
    const cnpj = limparCnpj(req.params.cnpj);
    const cnpjFormatado = formatarCnpj(cnpj);

    try {
        const result = await pool.query(
            `SELECT COD_EMP, ATIVO
             FROM EMPRESAS
             WHERE CNPJ = $1`,
            [cnpjFormatado]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({
                erro: 'Empresa não encontrada'
            });
        }

        const empresa = result.rows[0];

        if (empresa.ativo === false) {
            return res.status(403).json({
                sucesso: false,
                liberado: false,
                erro: 'Empresa inativa. Reative a empresa antes de desbloqueá-la.'
            });
        }

        await pool.query(
            `UPDATE EMPRESAS
             SET BLOQUEADO = FALSE,
                 MOTIVO_BLOQUEIO = NULL
             WHERE COD_EMP = $1`,
            [empresa.cod_emp]
        );

        res.json({
            sucesso: true,
            liberado: true,
            ativo: true,
            cnpj
        });

    } catch (error) {
        console.error('Erro ao liberar:', error);

        res.status(500).json({
            erro: 'Erro ao liberar empresa'
        });
    }
});


// =============================================
// Bloqueia o acesso da empresa ao sistema.
// ROTA: BLOQUEAR EMPRESA
// =============================================
app.delete('/bloquear/:cnpj', authOuSenha, async (req, res) => {
    const cnpj = limparCnpj(req.params.cnpj);
    const cnpjFormatado = formatarCnpj(cnpj);

    try {
        const result = await pool.query(
            'UPDATE EMPRESAS SET BLOQUEADO = TRUE, MOTIVO_BLOQUEIO = $1 WHERE CNPJ = $2',
            ['BLOQUEIO_MANUAL', cnpjFormatado]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({ erro: 'Empresa não encontrada' });
        }

        res.json({ sucesso: true, bloqueado: true, cnpj: cnpj });

    } catch (error) {
        console.error('Erro ao bloquear:', error);
        res.status(500).json({ erro: 'Erro ao bloquear empresa' });
    }
});

// =============================================
// Registra o pagamento de uma parcela.
// ROTA: DAR BAIXA EM UMA PARCELA
// =============================================
app.post('/baixar-parcela/:cnpj/:numero', authOuSenha, async (req, res) => {

    const cnpj = limparCnpj(req.params.cnpj);
    const cnpjFormatado = formatarCnpj(cnpj);
    const numero = parseInt(req.params.numero);

    const { forma_pagamento } = req.body;

    if (!Number.isInteger(numero) || numero <= 0) {
        return res.status(400).json({
            sucesso: false,
            erro: 'Número da parcela inválido.'
        });
    }

    if (!forma_pagamento) {
        return res.status(400).json({
            sucesso: false,
            erro: 'Informe a forma de pagamento.'
        });
    }

    try {
        const empresaResult = await pool.query(
            'SELECT COD_EMP FROM EMPRESAS WHERE CNPJ = $1',
            [cnpjFormatado]
        );

        if (empresaResult.rows.length === 0) {
            return res.status(404).json({
                sucesso: false,
                erro: 'Empresa não encontrada.'
            });
        }

        const codEmp = empresaResult.rows[0].cod_emp;

        // Atualiza multa e juros antes da baixa
        await atualizarEncargosParcelas(codEmp);

        const result = await pool.query(
            `UPDATE PARCELAS
             SET
                PAGO = TRUE,
                DATA_PAGAMENTO = CURRENT_DATE,
                FORMA_PAGAMENTO = $1,
                VALOR_PAGO = ROUND(
                    VALOR + COALESCE(JUROS, 0) + COALESCE(MULTA, 0),
                    2
                ),
                STATUS = 'PAGA'
             WHERE COD_EMP = $2
               AND NUMERO_PARCELA = $3
               AND PAGO = FALSE
             RETURNING
                NUMERO_PARCELA,
                VALOR,
                COALESCE(JUROS, 0) AS JUROS,
                COALESCE(MULTA, 0) AS MULTA,
                VALOR_PAGO`,
            [forma_pagamento, codEmp, numero]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({
                sucesso: false,
                erro: 'Parcela não encontrada ou já paga.'
            });
        }

        const parcela = result.rows[0];

        console.log(
            `Parcela ${numero} da empresa ${cnpj} baixada. Valor recebido: R$ ${parcela.valor_pago}`
        );

        return res.json({
            sucesso: true,
            mensagem: 'Baixa realizada com sucesso.',
            parcela: {
                numero_parcela: parcela.numero_parcela,
                valor_original: parcela.valor,
                juros: parcela.juros,
                multa: parcela.multa,
                valor_pago: parcela.valor_pago
            }
        });

    } catch (error) {
        console.error('Erro ao dar baixa:', error);

        return res.status(500).json({
            sucesso: false,
            erro: 'Erro ao dar baixa na parcela.',
            detalhe: error.message
        });
    }
});


// =============================================
// Desfaz o registro de pagamento de uma parcela.
// ROTA: CANCELAR BAIXA DE UMA PARCELA
// =============================================
app.post('/cancelar-baixa-parcela/:cnpj/:numero', authOuSenha, async (req, res) => {
    const cnpj = limparCnpj(req.params.cnpj);
    const cnpjFormatado = formatarCnpj(cnpj);
    const numero = parseInt(req.params.numero);

    console.log(`📌 Cancelar baixa - CNPJ: ${cnpj}, Parcela: ${numero}`);

    try {
        const empresaResult = await pool.query(
            'SELECT COD_EMP FROM EMPRESAS WHERE CNPJ = $1',
            [cnpjFormatado]
        );

        if (empresaResult.rows.length === 0) {
            return res.status(404).json({ erro: 'Empresa não encontrada' });
        }

        const codEmp = empresaResult.rows[0].cod_emp;

        await pool.query(
            `UPDATE PARCELAS 
             SET PAGO = FALSE, 
                 DATA_PAGAMENTO = NULL, 
                 FORMA_PAGAMENTO = NULL,
                 STATUS = CASE 
                     WHEN DATA_VENCIMENTO < CURRENT_DATE THEN 'ATRASADA'
                     ELSE 'PENDENTE'
                 END
             WHERE COD_EMP = $1 AND NUMERO_PARCELA = $2`,
            [codEmp, numero]
        );

        console.log(`✅ Baixa da parcela ${numero} cancelada com sucesso`);
        res.json({ sucesso: true, mensagem: 'Baixa cancelada com sucesso' });

    } catch (error) {
        console.error('❌ Erro ao cancelar baixa:', error);
        res.status(500).json({ erro: 'Erro ao cancelar baixa', detalhe: error.message });
    }
});

// =============================================
// Gera parcelas para a empresa conforme os dados enviados.
// ROTA: GERAR MÚLTIPLAS PARCELAS
// =============================================
app.post('/gerar-parcelas/:cnpj', authOuSenha, async (req, res) => {
    const cnpj = limparCnpj(req.params.cnpj);
    const cnpjFormatado = formatarCnpj(cnpj);
    const { parcelas } = req.body;

    console.log(`📌 Gerar parcelas - CNPJ: ${cnpj}`);
    console.log(`📦 Parcelas a gerar: ${parcelas.length}`);

    try {
        const empresaResult = await pool.query(
            'SELECT COD_EMP FROM EMPRESAS WHERE CNPJ = $1',
            [cnpjFormatado]
        );

        if (empresaResult.rows.length === 0) {
            return res.status(404).json({ erro: 'Empresa não encontrada' });
        }

        const codEmp = empresaResult.rows[0].cod_emp;

        const maxParcelaResult = await pool.query(
            'SELECT MAX(NUMERO_PARCELA) as max FROM PARCELAS WHERE COD_EMP = $1',
            [codEmp]
        );

        let proximoNumero = (maxParcelaResult.rows[0].max || 0) + 1;
        console.log(`📌 Próximo número de parcela: ${proximoNumero}`);

        let inseridas = 0;
        for (const parcela of parcelas) {
            let status = 'PENDENTE';
            const dataVencimento = new Date(parcela.data_vencimento);
            const hoje = new Date();
            hoje.setHours(0, 0, 0, 0);

            if (parcela.pago) {
                status = 'PAGA';
            } else if (dataVencimento < hoje) {
                status = 'ATRASADA';
            }

            const result = await pool.query(
                `INSERT INTO PARCELAS
 (COD_EMP, NUMERO_PARCELA, VALOR, DATA_VENCIMENTO, PAGO, STATUS, FORMA_PAGAMENTO, DESCRICAO)
 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
                [codEmp, proximoNumero, parcela.valor, parcela.data_vencimento,
                    parcela.pago || false, status, null, String(parcela.descricao || '').trim().slice(0, 200) || null]
            );

            if (result.rowCount > 0) {
                inseridas++;
                proximoNumero++;
            }
        }

        console.log(`✅ Geradas ${inseridas} parcelas para empresa ${cnpj}`);
        res.json({ sucesso: true, mensagem: `${inseridas} parcelas geradas com sucesso` });

    } catch (error) {
        console.error('❌ Erro ao gerar parcelas:', error);
        res.status(500).json({ erro: 'Erro ao gerar parcelas', detalhe: error.message });
    }
});

// =============================================
// Exclui uma parcela que ainda não foi paga.
// ROTA: EXCLUIR PARCELA PENDENTE
// =============================================

app.delete('/excluir-parcela/:cnpj/:numero', authOuSenha, async (req, res) => {
    const cnpj = limparCnpj(req.params.cnpj);
    const cnpjFormatado = formatarCnpj(cnpj);
    const numero = parseInt(req.params.numero);

    if (!Number.isInteger(numero) || numero <= 0) {
        return res.status(400).json({
            sucesso: false,
            erro: 'Número da parcela inválido.'
        });
    }

    try {
        // Localizar empresa
        const empresaResult = await pool.query(
            `SELECT COD_EMP
             FROM EMPRESAS
             WHERE CNPJ = $1`,
            [cnpjFormatado]
        );

        if (empresaResult.rows.length === 0) {
            return res.status(404).json({
                sucesso: false,
                erro: 'Empresa não encontrada.'
            });
        }

        const codEmp = empresaResult.rows[0].cod_emp;

        // Excluir somente se a parcela ainda não estiver paga
        const result = await pool.query(
            `DELETE FROM PARCELAS
             WHERE COD_EMP = $1
               AND NUMERO_PARCELA = $2
               AND PAGO = FALSE
             RETURNING NUMERO_PARCELA`,
            [codEmp, numero]
        );

        if (result.rowCount === 0) {
            return res.status(403).json({
                sucesso: false,
                erro: 'Parcela não encontrada ou já paga. Somente parcelas pendentes podem ser excluídas.'
            });
        }

        console.log(
            `Parcela ${numero} da empresa ${cnpj} excluída com sucesso.`
        );

        return res.json({
            sucesso: true,
            mensagem: `Parcela ${numero} excluída com sucesso.`
        });

    } catch (error) {
        console.error('Erro ao excluir parcela:', error);

        return res.status(500).json({
            sucesso: false,
            erro: 'Erro interno ao excluir parcela.',
            detalhe: error.message
        });
    }
});

// =============================================
// Retorna as parcelas da empresa associada à sessão do cliente.
// ROTA: LISTAR PARCELAS DO CLIENTE
// =============================================

app.get('/cliente/parcelas', auth, async (req, res) => {
    if (req.user?.role !== 'cliente') {
        return res.status(403).json({
            erro: 'Acesso permitido somente para clientes.'
        });
    }

    const codEmp = Number(req.user.cod_emp);

    if (!Number.isInteger(codEmp) || codEmp <= 0) {
        return res.status(401).json({
            erro: 'Sessão sem empresa vinculada. Entre novamente.'
        });
    }

    try {
        const empresaResult = await pool.query(
            `SELECT
                CNPJ AS cnpj,
                NOME_FANTASIA AS nome,
                RAZAO_SOCIAL AS razao_social,
                EMAIL AS email,
                TELEFONE AS telefone,
                PLANO AS plano,
                VALOR_MENSAL AS valor_mensal,
                DATA_CADASTRO AS data_cadastro,
                ATIVO AS ativo
             FROM EMPRESAS
             WHERE COD_EMP = $1`,
            [codEmp]
        );

        if (empresaResult.rowCount === 0) {
            return res.status(404).json({
                erro: 'Empresa não encontrada.'
            });
        }

        await atualizarEncargosParcelas(codEmp);

        const parcelasResult = await pool.query(
            `SELECT
    NUMERO_PARCELA AS numero_parcela,
    VALOR::DECIMAL(10,2) AS valor_original,
    COALESCE(JUROS, 0)::DECIMAL(10,2) AS juros,
    COALESCE(MULTA, 0)::DECIMAL(10,2) AS multa,

    (
        VALOR + COALESCE(JUROS, 0) + COALESCE(MULTA, 0)
    )::DECIMAL(10,2) AS valor_atualizado,

    DATA_VENCIMENTO AS data_vencimento,
    DATA_PAGAMENTO AS data_pagamento,
    PAGO AS pago,
    FORMA_PAGAMENTO AS forma_pagamento,
    STATUS AS status,
    DESCRICAO AS descricao

FROM PARCELAS
WHERE COD_EMP = $1
ORDER BY NUMERO_PARCELA ASC`,
            [codEmp]
        );

        return res.json({
            empresa: empresaResult.rows[0],
            parcelas: parcelasResult.rows
        });

    } catch (error) {
        console.error('Erro ao consultar parcelas do cliente:', error);

        return res.status(500).json({
            erro: 'Erro ao consultar mensalidades.'
        });
    }
});

// =============================================
// Alterna o bloqueio manual da empresa entre ativo e inativo.
// ROTA: ALTERNAR BLOQUEIO MANUAL (Toggle)
// =============================================

app.post('/empresa/:cnpj/toggle-bloqueio', authOuSenha, async (req, res) => {
    const cnpj = limparCnpj(req.params.cnpj);
    const cnpjFormatado = formatarCnpj(cnpj);

    try {
        const empresaResult = await pool.query(
            `SELECT BLOQUEADO, ATIVO
             FROM EMPRESAS
             WHERE CNPJ = $1`,
            [cnpjFormatado]
        );

        if (empresaResult.rows.length === 0) {
            return res.status(404).json({
                erro: 'Empresa não encontrada'
            });
        }

        const empresa = empresaResult.rows[0];

        if (empresa.ativo === false) {
            return res.status(403).json({
                sucesso: false,
                bloqueado: true,
                ativo: false,
                erro: 'Empresa inativa. Reative a empresa antes de alterar o bloqueio.'
            });
        }

        const bloqueadoAtual = empresa.bloqueado === true;
        const novoBloqueio = !bloqueadoAtual;

        const motivo = novoBloqueio
            ? 'BLOQUEIO_MANUAL_ADMIN'
            : 'DESBLOQUEIO_MANUAL_ADMIN';

        await pool.query(
            `UPDATE EMPRESAS
             SET BLOQUEADO = $1,
                 MOTIVO_BLOQUEIO = $2
             WHERE CNPJ = $3`,
            [novoBloqueio, motivo, cnpjFormatado]
        );

        console.log(
            `Empresa ${cnpj} - Bloqueio manual: ${novoBloqueio ? 'BLOQUEADA' : 'DESBLOQUEADA'
            }`
        );

        res.json({
            sucesso: true,
            bloqueado: novoBloqueio,
            ativo: true,
            mensagem: novoBloqueio
                ? 'Empresa bloqueada manualmente'
                : 'Empresa desbloqueada manualmente'
        });

    } catch (error) {
        console.error('Erro ao alternar bloqueio:', error);

        res.status(500).json({
            erro: 'Erro ao alternar bloqueio'
        });
    }
});


// =============================================
// Consulta o status de bloqueio considerando a tolerância de 15 dias.
// ROTA: VERIFICAR BLOQUEIO COM TOLERÂNCIA DE 15 DIAS
// =============================================

app.get('/empresa/:cnpj/status-bloqueio', async (req, res) => {
    const cnpj = limparCnpj(req.params.cnpj);
    const cnpjFormatado = formatarCnpj(cnpj);

    console.log(`Buscando empresa com CNPJ: ${cnpjFormatado}`);

    try {
        const empresaResult = await pool.query(
            `SELECT COD_EMP, BLOQUEADO, MOTIVO_BLOQUEIO, ATIVO
             FROM EMPRESAS
             WHERE CNPJ = $1`,
            [cnpjFormatado]
        );

        if (empresaResult.rows.length === 0) {
            return res.json({
                cadastrada: false,
                ativo: false,
                bloqueado: true,
                motivo: 'EMPRESA_NAO_CADASTRADA'
            });
        }

        const empresa = empresaResult.rows[0];

        // PRIORIDADE 1: EMPRESA INATIVA
        if (empresa.ativo === false) {
            return res.json({
                cadastrada: true,
                ativo: false,
                bloqueado: true,
                motivo: 'EMPRESA_INATIVA',
                bloqueio_manual: true,
                pode_desbloquear: false,
                nivel_aviso: 3,
                dias_atraso: 0,
                dias_restantes: 0,
                mensagem: 'Esta empresa está desativada. Entre em contato com o administrador.'
            });
        }

        // PRIORIDADE 2: BLOQUEIO MANUAL OU AUTOMÁTICO
        if (empresa.bloqueado === true) {
            const motivo = empresa.motivo_bloqueio || 'BLOQUEIO_MANUAL';
            const isManual = motivo.toUpperCase().includes('MANUAL');

            const parcelasResult = await pool.query(
                `SELECT
                    COUNT(*) AS total,
                    MIN(DATA_VENCIMENTO) AS primeira_vencida
                 FROM PARCELAS
                 WHERE COD_EMP = $1
                   AND PAGO = FALSE
                   AND DATA_VENCIMENTO < CURRENT_DATE`,
                [empresa.cod_emp]
            );

            let diasAtraso = 0;

            if (Number(parcelasResult.rows[0].total) > 0) {
                const primeiraVencimento = new Date(
                    parcelasResult.rows[0].primeira_vencida
                );

                const hoje = new Date();

                primeiraVencimento.setHours(0, 0, 0, 0);
                hoje.setHours(0, 0, 0, 0);

                diasAtraso = Math.floor(
                    (hoje - primeiraVencimento) / (1000 * 60 * 60 * 24)
                );
            }

            return res.json({
                cadastrada: true,
                ativo: true,
                bloqueado: true,
                motivo,
                bloqueio_manual: isManual,
                pode_desbloquear: true,
                nivel_aviso: 3,
                dias_atraso: diasAtraso,
                dias_restantes: 0,
                parcelas_vencidas: Number(parcelasResult.rows[0].total)
            });
        }

        // VERIFICAR PARCELAS ATRASADAS
        const parcelasResult = await pool.query(
            `SELECT
                COUNT(*) AS total,
                MIN(DATA_VENCIMENTO) AS primeira_vencida
             FROM PARCELAS
             WHERE COD_EMP = $1
               AND PAGO = FALSE
               AND DATA_VENCIMENTO < CURRENT_DATE`,
            [empresa.cod_emp]
        );

        const totalParcelasAtrasadas = Number(parcelasResult.rows[0].total);
        const temParcelasAtrasadas = totalParcelasAtrasadas > 0;

        if (!temParcelasAtrasadas) {
            await pool.query(
                `UPDATE EMPRESAS
                 SET data_ultimo_aviso = NULL,
                     dias_aviso_enviado = 0,
                     data_bloqueio_previsto = NULL
                 WHERE COD_EMP = $1`,
                [empresa.cod_emp]
            );

            return res.json({
                cadastrada: true,
                ativo: true,
                bloqueado: false,
                motivo: 'EM_DIA',
                nivel_aviso: 0,
                dias_atraso: 0,
                dias_restantes: 0
            });
        }

        // CALCULAR DIAS DE ATRASO
        const primeiraVencimento = new Date(
            parcelasResult.rows[0].primeira_vencida
        );

        const hoje = new Date();

        primeiraVencimento.setHours(0, 0, 0, 0);
        hoje.setHours(0, 0, 0, 0);

        const diasAtraso = Math.floor(
            (hoje - primeiraVencimento) / (1000 * 60 * 60 * 24)
        );

        console.log(`Dias de atraso: ${diasAtraso}`);

        // DIAS 1 A 3: TOLERÂNCIA INICIAL
        if (diasAtraso <= 3) {
            await pool.query(
                `UPDATE EMPRESAS
                 SET dias_aviso_enviado = 0,
                     data_bloqueio_previsto = CURRENT_DATE + INTERVAL '15 days'
                 WHERE COD_EMP = $1`,
                [empresa.cod_emp]
            );

            return res.json({
                cadastrada: true,
                ativo: true,
                bloqueado: false,
                motivo: 'TOLERANCIA_INICIAL',
                nivel_aviso: 0,
                dias_atraso: diasAtraso,
                dias_restantes: 15 - diasAtraso
            });
        }

        // DIAS 4 A 7: AVISO AMARELO
        if (diasAtraso >= 4 && diasAtraso <= 7) {
            await pool.query(
                `UPDATE EMPRESAS
                 SET data_ultimo_aviso = CURRENT_DATE,
                     dias_aviso_enviado = 1,
                     data_bloqueio_previsto = CURRENT_DATE + INTERVAL '8 days'
                 WHERE COD_EMP = $1`,
                [empresa.cod_emp]
            );

            const dataBloqueio = new Date();
            dataBloqueio.setDate(
                dataBloqueio.getDate() + (15 - diasAtraso)
            );

            return res.json({
                cadastrada: true,
                ativo: true,
                bloqueado: false,
                motivo: 'AVISO_AMARELO',
                nivel_aviso: 1,
                dias_atraso: diasAtraso,
                dias_restantes: 15 - diasAtraso,
                data_bloqueio_previsto: dataBloqueio.toISOString().split('T')[0]
            });
        }

        // DIAS 8 A 14: AVISO VERMELHO
        if (diasAtraso >= 8 && diasAtraso <= 14) {
            await pool.query(
                `UPDATE EMPRESAS
                 SET data_ultimo_aviso = CURRENT_DATE,
                     dias_aviso_enviado = 2,
                     data_bloqueio_previsto = CURRENT_DATE + INTERVAL '1 day'
                 WHERE COD_EMP = $1`,
                [empresa.cod_emp]
            );

            const dataBloqueio = new Date();
            dataBloqueio.setDate(
                dataBloqueio.getDate() + (15 - diasAtraso)
            );

            return res.json({
                cadastrada: true,
                ativo: true,
                bloqueado: false,
                motivo: 'AVISO_VERMELHO',
                nivel_aviso: 2,
                dias_atraso: diasAtraso,
                dias_restantes: 15 - diasAtraso,
                data_bloqueio_previsto: dataBloqueio.toISOString().split('T')[0]
            });
        }

        // 15 DIAS OU MAIS: BLOQUEIO AUTOMÁTICO
        if (diasAtraso >= 15) {
            await pool.query(
                `UPDATE EMPRESAS
                 SET BLOQUEADO = TRUE,
                     MOTIVO_BLOQUEIO = $1
                 WHERE COD_EMP = $2
                   AND ATIVO = TRUE`,
                ['BLOQUEIO_AUTOMATICO_15_DIAS', empresa.cod_emp]
            );

            return res.json({
                cadastrada: true,
                ativo: true,
                bloqueado: true,
                motivo: 'BLOQUEIO_AUTOMATICO',
                nivel_aviso: 3,
                dias_atraso: diasAtraso,
                bloqueio_manual: false,
                parcelas_vencidas: totalParcelasAtrasadas
            });
        }

        return res.json({
            cadastrada: true,
            ativo: true,
            bloqueado: false,
            motivo: 'VERIFICADO',
            nivel_aviso: 0,
            dias_atraso: diasAtraso,
            dias_restantes: 15 - diasAtraso
        });

    } catch (error) {
        console.error('Erro ao verificar status:', error);

        res.status(500).json({
            erro: 'Erro ao verificar status'
        });
    }
});

// =============================================
// Desativa a empresa sem remover seu cadastro.
// ROTA: DESATIVAR EMPRESA
// =============================================

app.post('/empresa/:cnpj/desativar', authOuSenha, async (req, res) => {
    const cnpj = limparCnpj(req.params.cnpj);
    const cnpjFormatado = formatarCnpj(cnpj);

    try {
        const result = await pool.query(
            `UPDATE EMPRESAS
             SET ATIVO = FALSE,
                 BLOQUEADO = TRUE,
                 MOTIVO_BLOQUEIO = 'EMPRESA_INATIVA'
             WHERE CNPJ = $1
             RETURNING COD_EMP`,
            [cnpjFormatado]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({
                erro: 'Empresa não encontrada.'
            });
        }

        console.log(`Empresa ${cnpj} desativada.`);

        res.json({
            sucesso: true,
            ativo: false,
            bloqueado: true,
            mensagem: 'Empresa desativada com sucesso.'
        });

    } catch (error) {
        console.error('Erro ao desativar empresa:', error);

        res.status(500).json({
            erro: 'Erro ao desativar empresa.'
        });
    }
});

// =============================================
// Reativa uma empresa que estava desativada.
// ROTA: REATIVAR EMPRESA
// =============================================

app.post('/empresa/:cnpj/reativar', authOuSenha, async (req, res) => {
    const cnpj = limparCnpj(req.params.cnpj);
    const cnpjFormatado = formatarCnpj(cnpj);

    try {
        const result = await pool.query(
            `UPDATE EMPRESAS
             SET ATIVO = TRUE,
                 BLOQUEADO = TRUE,
                 MOTIVO_BLOQUEIO = 'REATIVADA_AGUARDANDO_LIBERACAO'
             WHERE CNPJ = $1
             RETURNING COD_EMP`,
            [cnpjFormatado]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({
                erro: 'Empresa não encontrada.'
            });
        }

        console.log(`Empresa ${cnpj} reativada, aguardando liberação.`);

        res.json({
            sucesso: true,
            ativo: true,
            bloqueado: true,
            mensagem: 'Empresa reativada. Agora você pode desbloqueá-la.'
        });

    } catch (error) {
        console.error('Erro ao reativar empresa:', error);

        res.status(500).json({
            erro: 'Erro ao reativar empresa.'
        });
    }
});
// =============================================
// Cria um usuário responsável e vincula-o à empresa informada.
// ROTA: CADASTRAR RESPONSÁVEL
// =============================================

app.post('/responsaveis', authOuSenha, async (req, res) => {
    const { usuario, email, cargo, senha, cod_emp } = req.body;
    const codEmp = Number(cod_emp);

    if (
        !usuario?.trim() ||
        !email?.trim() ||
        !cargo?.trim() ||
        !senha ||
        senha.length < 8 ||
        !Number.isInteger(codEmp) ||
        codEmp <= 0
    ) {
        return res.status(400).json({
            erro: 'Informe usuário, e-mail, cargo, senha com pelo menos 8 caracteres e empresa válida.'
        });
    }

    try {
        const empresa = await pool.query(
            'SELECT COD_EMP FROM EMPRESAS WHERE COD_EMP = $1',
            [codEmp]
        );

        if (empresa.rowCount === 0) {
            return res.status(404).json({ erro: 'Empresa não encontrada.' });
        }

        const senhaHash = await bcrypt.hash(senha, 12);

        const resultado = await pool.query(
            `INSERT INTO RESPONSAVEIS
                (COD_EMP, USUARIO, EMAIL, CARGO, SENHA_HASH)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING COD_RESPONSAVEL, COD_EMP, USUARIO, EMAIL, CARGO, ATIVO, CRIADO_EM`,
            [codEmp, usuario.trim(), email.trim().toLowerCase(), cargo.trim(), senhaHash]
        );

        return res.status(201).json({
            sucesso: true,
            responsavel: resultado.rows[0]
        });
    } catch (error) {
        if (error.code === '23505') {
            return res.status(409).json({
                erro: 'Já existe um responsável com esse usuário ou e-mail nesta empresa.'
            });
        }

        console.error('Erro ao cadastrar responsável:', error);
        return res.status(500).json({ erro: 'Erro interno ao cadastrar responsável.' });
    }
});

// =============================================
// Informa que a API está disponível e apresenta dados básicos do serviço.
// ROTA INICIAL
// =============================================
app.get('/', (req, res) => {
    res.json({
        api: "API Desbloqueio - Funcionando com PostgreSQL!",
        status: "online",
        versao: "2.0.0"
    });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 API rodando na porta ${PORT} com PostgreSQL`);
});

// =============================================
// ROTAS: NOTIFICAÇÕES
// =============================================

// LISTAR notificações ativas (globais + da empresa, se codEmp informado)
app.get('/notificacoes', async (req, res) => {
    const codEmp = req.query.codEmp ? parseInt(req.query.codEmp) : null;

    try {
        // Limpa expiradas antes de listar
        await pool.query(
            `DELETE FROM notificacoes
             WHERE expira_em IS NOT NULL AND expira_em < now()`
        );

        let query, params;

        if (codEmp) {
            query = `
                SELECT cod_notif, titulo, mensagem, tipo, data_criacao, cod_emp, expira_em
                FROM notificacoes
                WHERE (cod_emp IS NULL OR cod_emp = $1)
                ORDER BY data_criacao DESC
                LIMIT 50
            `;
            params = [codEmp];
        } else {
            query = `
                SELECT cod_notif, titulo, mensagem, tipo, data_criacao, cod_emp, expira_em
                FROM notificacoes
                WHERE cod_emp IS NULL
                ORDER BY data_criacao DESC
                LIMIT 50
            `;
            params = [];
        }

        const result = await pool.query(query, params);
        res.json(result.rows);

    } catch (error) {
        console.error('❌ Erro ao listar notificações:', error);
        res.status(500).json({ erro: 'Erro ao listar notificações' });
    }
});

// CRIAR notificação (admin)
app.post('/notificacoes', authOuSenha, async (req, res) => {
    const { titulo, mensagem, tipo, codEmp, cod_emp, expira_em } = req.body;
    const empresaFinal = codEmp ?? cod_emp ?? null;

    if (!titulo || !mensagem) {
        return res.status(400).json({ erro: 'Título e mensagem são obrigatórios' });
    }

    try {
        const result = await pool.query(
            `INSERT INTO notificacoes (titulo, mensagem, tipo, ativo, cod_emp, expira_em)
             VALUES ($1, $2, $3, TRUE, $4, $5)
             RETURNING cod_notif, titulo, mensagem, tipo, data_criacao, cod_emp, expira_em`,
            [
                titulo.trim(),
                mensagem.trim(),
                tipo || 'info',
                empresaFinal,
                expira_em || null,
            ]
        );

        console.log(`✅ Notificação criada: ${titulo}`);
        res.status(201).json(result.rows[0]);

    } catch (error) {
        console.error('❌ Erro ao criar notificação:', error);
        res.status(500).json({ erro: 'Erro ao criar notificação' });
    }
});

// DELETAR notificação DE VERDADE (hard delete)
app.delete('/notificacoes/:id', authOuSenha, async (req, res) => {
    try {
        const result = await pool.query(
            'DELETE FROM notificacoes WHERE cod_notif = $1',
            [parseInt(req.params.id)]
        );

        if (result.rowCount === 0) {
            return res.status(404).json({ erro: 'Notificação não encontrada' });
        }

        console.log(`🗑️ Notificação ${req.params.id} deletada`);
        res.json({ sucesso: true });

    } catch (error) {
        console.error('❌ Erro ao deletar notificação:', error);
        res.status(500).json({ erro: 'Erro ao deletar' });
    }
});

// =============================================
// MIDDLEWARE: AUTENTICAÇÃO JWT (usado em /me)
// =============================================
function auth(req, res, next) {
    const header = req.headers['authorization'];

    if (!header || !header.startsWith('Bearer ')) {
        return res.status(401).json({ erro: 'Token não fornecido' });
    }

    const token = header.replace('Bearer ', '');

    try {
        req.user = jwt.verify(token, process.env.JWT_SECRET);
        next();
    } catch (e) {
        return res.status(401).json({ erro: 'Token inválido ou expirado' });
    }
}

// =============================================
// Autentica o usuário e retorna os dados da sessão.
// ROTA: LOGIN
// =============================================
app.post('/login', loginLimiter, async (req, res) => {
    const { usuario, senha, tipo } = req.body;

    if (!usuario || !senha) {
        return res.status(400).json({
            erro: 'Usuário/e-mail e senha são obrigatórios'
        });
    }

    // Login de responsável da empresa
    if (tipo === 'cliente') {
        try {
            const resultado = await pool.query(
                `SELECT
                    R.COD_RESPONSAVEL,
                    R.COD_EMP,
                    R.USUARIO,
                    R.EMAIL,
                    R.CARGO,
                    R.SENHA_HASH,
                    E.NOME_FANTASIA
                 FROM RESPONSAVEIS R
                 JOIN EMPRESAS E ON E.COD_EMP = R.COD_EMP
                 WHERE (
                     LOWER(R.USUARIO) = LOWER($1)
                     OR LOWER(R.EMAIL) = LOWER($1)
                 )
                   AND R.ATIVO = TRUE
                   AND E.ATIVO = TRUE`,
                [usuario.trim()]
            );

            let responsavel = null;

            for (const candidato of resultado.rows) {
                if (await bcrypt.compare(senha, candidato.senha_hash)) {
                    responsavel = candidato;
                    break;
                }
            }

            if (!responsavel) {
                return res.status(401).json({
                    erro: 'Usuário/e-mail ou senha inválidos'
                });
            }

            const token = jwt.sign(
                {
                    id: responsavel.cod_responsavel,
                    usuario: responsavel.usuario,
                    role: 'cliente',
                    cod_emp: responsavel.cod_emp
                },
                process.env.JWT_SECRET,
                { expiresIn: '8h' }
            );

            return res.json({
                token,
                user: {
                    id: responsavel.cod_responsavel,
                    usuario: responsavel.usuario,
                    nome: responsavel.usuario,
                    email: responsavel.email,
                    cargo: responsavel.cargo,
                    empresa_id: responsavel.cod_emp,
                    empresa: responsavel.nome_fantasia
                }
            });
        } catch (error) {
            console.error('Erro no login do cliente:', error);
            return res.status(500).json({
                erro: 'Erro interno no login do cliente'
            });
        }
    }

    // Login administrativo
    try {
        const resultado = await pool.query(
            'SELECT * FROM usuarios_admin WHERE usuario = $1 AND ativo = TRUE',
            [usuario]
        );

        if (resultado.rows.length === 0) {
            return res.status(401).json({
                erro: 'Usuário ou senha inválidos'
            });
        }

        const admin = resultado.rows[0];
        const senhaValida = await bcrypt.compare(senha, admin.senha_hash);

        if (!senhaValida) {
            return res.status(401).json({
                erro: 'Usuário ou senha inválidos'
            });
        }

        const token = jwt.sign(
            {
                id: admin.cod_admin,
                usuario: admin.usuario,
                nome: admin.nome,
                role: admin.role
            },
            process.env.JWT_SECRET,
            { expiresIn: '8h' }
        );

        return res.json({
            token,
            user: {
                id: admin.cod_admin,
                usuario: admin.usuario,
                nome: admin.nome,
                role: admin.role
            }
        });
    } catch (error) {
        console.error('Erro no login:', error);
        return res.status(500).json({
            erro: 'Erro interno no login'
        });
    }
});

// =============================================
// Valida o token da sessão e retorna os dados do usuário autenticado.
// ROTA: VALIDAR TOKEN
// =============================================
app.get('/me', auth, async (req, res) => {
    try {
        const r = await pool.query(
            'SELECT cod_admin, usuario, nome, role, ativo FROM usuarios_admin WHERE cod_admin = $1',
            [req.user.id]
        );

        if (r.rows.length === 0 || !r.rows[0].ativo) {
            return res.status(401).json({ erro: 'Usuário inativo' });
        }

        res.json({ user: r.rows[0] });

    } catch (error) {
        console.error('Erro em /me:', error);
        res.status(500).json({ erro: 'Erro interno' });
    }
});

// =============================================
// ROTA: GERAR LICENÇA
// =============================================
const crypto = require('crypto');

app.post('/licencas/gerar', authOuSenha, async (req, res) => {
    const { cnpj, cliente, id_maquina } = req.body;

    if (!cnpj || !cliente || !id_maquina) {
        return res.status(400).json({ erro: 'CNPJ, cliente e ID da máquina são obrigatórios' });
    }

    const cnpjLimpo = cnpj.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
    if (cnpjLimpo.length !== 14) {
        return res.status(400).json({ erro: 'CNPJ inválido' });
    }

    try {
        const privateKeyBase64 = process.env.PRIVATE_KEY_BASE64;
        if (!privateKeyBase64) {
            console.error('❌ PRIVATE_KEY_BASE64 não configurada');
            return res.status(500).json({ erro: 'Chave privada não configurada no servidor' });
        }

        // Aceita base64 puro (DER) ou PEM completo
        let privateKeyPem;
        if (privateKeyBase64.includes('-----BEGIN')) {
            privateKeyPem = privateKeyBase64;
        } else {
            // Remove quebras/espaços e reconstrói o PEM
            const limpo = privateKeyBase64.replace(/\s/g, '');
            const linhas = limpo.match(/.{1,64}/g).join('\n');
            privateKeyPem = `-----BEGIN PRIVATE KEY-----\n${linhas}\n-----END PRIVATE KEY-----\n`;
        }

        // Validade: +1 ano
        const hoje = new Date();
        const validade = new Date(hoje);
        validade.setFullYear(validade.getFullYear() + 1);
        const validadeStr = validade.toISOString().split('T')[0];

        const licenca = {
            cnpj: cnpjLimpo,
            cliente: cliente.trim(),
            validade: validadeStr,
            plano: 'MENSAL',
            idMaquina: id_maquina.trim()
        };

        const jsonStr = JSON.stringify(licenca);
        const dadosBase64 = Buffer.from(jsonStr, 'utf8').toString('base64');

        const sign = crypto.createSign('RSA-SHA256');
        sign.update(dadosBase64);
        sign.end();
        const assinaturaBuffer = sign.sign(privateKeyPem);
        const assinaturaBase64 = assinaturaBuffer.toString('base64');

        const licencaFinal = {
            dados: dadosBase64,
            assinatura: assinaturaBase64
        };

        const arquivoJson = JSON.stringify(licencaFinal, null, 2);
        const arquivoBase64 = Buffer.from(arquivoJson, 'utf8').toString('base64');

        console.log(`✅ Licença gerada: ${cnpjLimpo} - ${cliente}`);

        res.json({
            sucesso: true,
            arquivo_base64: arquivoBase64,
            nome_arquivo: `${cnpjLimpo}.dat`
        });

    } catch (error) {
        console.error('❌ Erro ao gerar licença:', error);
        res.status(500).json({ erro: 'Erro ao gerar licença', detalhe: error.message });
    }
});

// =============================================
// PROTEÇÃO DAS ROTAS DE RESPONSÁVEIS
// =============================================

function exigirAdminResponsaveis(req, res, next) {
    const usandoSenhaLegada =
        req.headers['x-senha'] === SENHA_ADMIN;

    if (usandoSenhaLegada) {
        return next();
    }

    if (!req.user || req.user.role !== 'admin') {
        return res.status(403).json({
            erro: 'Acesso permitido somente para administradores.'
        });
    }

    next();
}


// =============================================
// 1. LISTAR RESPONSÁVEIS DE UMA EMPRESA
// GET /empresas/:codEmp/responsaveis
// =============================================

app.get(
    '/empresas/:codEmp/responsaveis',
    authOuSenha,
    exigirAdminResponsaveis,
    async (req, res) => {
        const codEmp = Number(req.params.codEmp);

        if (!Number.isInteger(codEmp) || codEmp <= 0) {
            return res.status(400).json({
                erro: 'COD_EMP inválido.'
            });
        }

        try {
            const result = await pool.query(
                `SELECT
                    R.COD_RESPONSAVEL,
                    R.USUARIO,
                    R.EMAIL,
                    RE.CARGO,
                    RE.ATIVO,
                    RE.CRIADO_EM
                 FROM RESPONSAVEL_EMPRESAS RE
                 JOIN RESPONSAVEIS R
                   ON R.COD_RESPONSAVEL = RE.COD_RESPONSAVEL
                 WHERE RE.COD_EMP = $1
                 ORDER BY R.USUARIO`,
                [codEmp]
            );

            return res.json({
                responsaveis: result.rows
            });

        } catch (error) {
            console.error('Erro ao listar responsáveis:', error);

            return res.status(500).json({
                erro: 'Erro ao listar responsáveis.'
            });
        }
    }
);


// =============================================
// 2. LISTAR RESPONSÁVEIS DISPONÍVEIS
// GET /responsaveis/disponiveis?cod_emp=1
// =============================================

app.get(
    '/responsaveis/disponiveis',
    authOuSenha,
    exigirAdminResponsaveis,
    async (req, res) => {
        const codEmp = Number(req.query.cod_emp);

        if (!Number.isInteger(codEmp) || codEmp <= 0) {
            return res.status(400).json({
                erro: 'COD_EMP inválido.'
            });
        }

        try {
            const result = await pool.query(
                `SELECT
                    R.COD_RESPONSAVEL,
                    R.USUARIO,
                    R.EMAIL
                 FROM RESPONSAVEIS R
                 WHERE R.ATIVO = TRUE
                   AND NOT EXISTS (
                       SELECT 1
                       FROM RESPONSAVEL_EMPRESAS RE
                       WHERE RE.COD_RESPONSAVEL = R.COD_RESPONSAVEL
                         AND RE.COD_EMP = $1
                   )
                 ORDER BY R.USUARIO`,
                [codEmp]
            );

            return res.json({
                responsaveis: result.rows
            });

        } catch (error) {
            console.error('Erro ao listar responsáveis disponíveis:', error);

            return res.status(500).json({
                erro: 'Erro ao listar responsáveis disponíveis.'
            });
        }
    }
);


// =============================================
// 3. VINCULAR RESPONSÁVEL A OUTRA EMPRESA
// POST /responsaveis/:id/empresas
// =============================================

app.post(
    '/responsaveis/:id/empresas',
    authOuSenha,
    exigirAdminResponsaveis,
    async (req, res) => {
        const codResponsavel = Number(req.params.id);
        const codEmp = Number(req.body?.cod_emp);
        const cargo = String(req.body?.cargo || '').trim();

        if (
            !Number.isInteger(codResponsavel) ||
            codResponsavel <= 0 ||
            !Number.isInteger(codEmp) ||
            codEmp <= 0
        ) {
            return res.status(400).json({
                erro: 'Responsável ou empresa inválidos.'
            });
        }

        try {
            const result = await pool.query(
                `INSERT INTO RESPONSAVEL_EMPRESAS
                    (COD_RESPONSAVEL, COD_EMP, CARGO, ATIVO)
                 SELECT
                    R.COD_RESPONSAVEL,
                    E.COD_EMP,
                    $3,
                    TRUE
                 FROM RESPONSAVEIS R
                 CROSS JOIN EMPRESAS E
                 WHERE R.COD_RESPONSAVEL = $1
                   AND R.ATIVO = TRUE
                   AND E.COD_EMP = $2
                   AND E.ATIVO = TRUE
                 ON CONFLICT (COD_RESPONSAVEL, COD_EMP)
                 DO UPDATE SET
                    CARGO = EXCLUDED.CARGO,
                    ATIVO = TRUE
                 RETURNING
                    COD_RESPONSAVEL,
                    COD_EMP,
                    CARGO,
                    ATIVO`,
                [codResponsavel, codEmp, cargo]
            );

            if (!result.rowCount) {
                return res.status(404).json({
                    erro: 'Responsável ou empresa não encontrados/ativos.'
                });
            }

            return res.status(201).json({
                sucesso: true,
                vinculo: result.rows[0]
            });

        } catch (error) {
            console.error('Erro ao vincular responsável:', error);

            return res.status(500).json({
                erro: 'Erro ao vincular responsável.'
            });
        }
    }
);


// =============================================
// 4. EDITAR RESPONSÁVEL E SEU VÍNCULO
// PUT /responsaveis/:id/empresas/:codEmp
// =============================================

app.put(
    '/responsaveis/:id/empresas/:codEmp',
    authOuSenha,
    exigirAdminResponsaveis,
    async (req, res) => {
        const codResponsavel = Number(req.params.id);
        const codEmp = Number(req.params.codEmp);

        const { usuario, email, cargo, senha } = req.body || {};

        if (
            !Number.isInteger(codResponsavel) ||
            codResponsavel <= 0 ||
            !Number.isInteger(codEmp) ||
            codEmp <= 0 ||
            !usuario?.trim() ||
            !email?.trim() ||
            !cargo?.trim()
        ) {
            return res.status(400).json({
                erro: 'Informe usuário, e-mail e cargo válidos.'
            });
        }

        const client = await pool.connect();

        try {
            await client.query('BEGIN');

            const conta = await client.query(
                `UPDATE RESPONSAVEIS
                 SET
                    USUARIO = $1,
                    EMAIL = $2,
                    SENHA_HASH = COALESCE($3, SENHA_HASH)
                 WHERE COD_RESPONSAVEL = $4
                   AND ATIVO = TRUE
                 RETURNING COD_RESPONSAVEL, USUARIO, EMAIL`,
                [
                    usuario.trim(),
                    email.trim().toLowerCase(),
                    senha ? await bcrypt.hash(senha, 12) : null,
                    codResponsavel
                ]
            );

            if (!conta.rowCount) {
                await client.query('ROLLBACK');

                return res.status(404).json({
                    erro: 'Responsável não encontrado.'
                });
            }

            const vinculo = await client.query(
                `UPDATE RESPONSAVEL_EMPRESAS
                 SET CARGO = $1
                 WHERE COD_RESPONSAVEL = $2
                   AND COD_EMP = $3
                   AND ATIVO = TRUE
                 RETURNING COD_RESPONSAVEL, COD_EMP, CARGO, ATIVO`,
                [cargo.trim(), codResponsavel, codEmp]
            );

            if (!vinculo.rowCount) {
                await client.query('ROLLBACK');

                return res.status(404).json({
                    erro: 'Vínculo do responsável com esta empresa não encontrado.'
                });
            }

            await client.query('COMMIT');

            return res.json({
                sucesso: true,
                responsavel: conta.rows[0],
                vinculo: vinculo.rows[0]
            });

        } catch (error) {
            await client.query('ROLLBACK');

            if (error.code === '23505') {
                return res.status(409).json({
                    erro: 'Já existe uma conta com esse usuário ou e-mail.'
                });
            }

            console.error('Erro ao editar responsável:', error);

            return res.status(500).json({
                erro: 'Erro ao editar responsável.'
            });

        } finally {
            client.release();
        }
    }
);


// =============================================
// 5. REMOVER VÍNCULO DO RESPONSÁVEL
// DELETE /responsaveis/:id/empresas/:codEmp
// =============================================

app.delete(
    '/responsaveis/:id/empresas/:codEmp',
    authOuSenha,
    exigirAdminResponsaveis,
    async (req, res) => {
        const codResponsavel = Number(req.params.id);
        const codEmp = Number(req.params.codEmp);

        if (
            !Number.isInteger(codResponsavel) ||
            codResponsavel <= 0 ||
            !Number.isInteger(codEmp) ||
            codEmp <= 0
        ) {
            return res.status(400).json({
                erro: 'Responsável ou empresa inválidos.'
            });
        }

        try {
            const result = await pool.query(
                `DELETE FROM RESPONSAVEL_EMPRESAS
                 WHERE COD_RESPONSAVEL = $1
                   AND COD_EMP = $2`,
                [codResponsavel, codEmp]
            );

            if (!result.rowCount) {
                return res.status(404).json({
                    erro: 'Vínculo não encontrado.'
                });
            }

            return res.json({
                sucesso: true,
                mensagem: 'Acesso à empresa removido com sucesso.'
            });

        } catch (error) {
            console.error('Erro ao remover vínculo:', error);

            return res.status(500).json({
                erro: 'Erro ao remover vínculo.'
            });
        }
    }
);


// =============================================
// 6. SELECIONAR EMPRESA DO CLIENTE
// POST /cliente/selecionar-empresa
// =============================================

app.post('/cliente/selecionar-empresa', auth, async (req, res) => {
    // Aceita tanto o token temporário do primeiro login quanto o token normal
    // de cliente, para permitir trocar de empresa durante a sessão.
    if (req.user?.role !== 'cliente') {
        return res.status(403).json({ erro: 'Acesso permitido somente para clientes.' });
    }

    const codEmp = Number(req.body?.cod_emp);

    if (!Number.isInteger(codEmp) || codEmp <= 0) {
        return res.status(400).json({
            erro: 'Empresa inválida.'
        });
    }

    try {
        const result = await pool.query(
            `SELECT
                E.COD_EMP AS cod_emp,
                E.NOME_FANTASIA AS nome_fantasia,
                E.CNPJ AS cnpj,
                RE.CARGO AS cargo,
                E.PLANO AS plano
             FROM RESPONSAVEL_EMPRESAS RE
             JOIN EMPRESAS E
               ON E.COD_EMP = RE.COD_EMP
             WHERE RE.COD_RESPONSAVEL = $1
               AND RE.COD_EMP = $2
               AND RE.ATIVO = TRUE
               AND E.ATIVO = TRUE`,
            [req.user.id, codEmp]
        );

        if (!result.rowCount) {
            return res.status(403).json({
                erro: 'Este responsável não tem acesso a essa empresa.'
            });
        }

        const empresa = result.rows[0];

        const token = jwt.sign(
            {
                id: req.user.id,
                usuario: req.user.usuario,
                role: 'cliente',
                cod_emp: empresa.cod_emp
            },
            process.env.JWT_SECRET,
            { expiresIn: '8h' }
        );

        return res.json({
            token,
            user: {
                id: req.user.id,
                usuario: req.user.usuario
            },
            empresa
        });

    } catch (error) {
        console.error('Erro ao selecionar empresa:', error);

        return res.status(500).json({
            erro: 'Erro ao selecionar empresa.'
        });
    }
});

app.get('/cliente/empresas', auth, async (req, res) => {
    if (req.user?.role !== 'cliente') {
        return res.status(403).json({ erro: 'Acesso permitido somente para clientes.' });
    }
    const codResponsavel = Number(req.user.id ?? req.user.cod_responsavel);
    if (!Number.isInteger(codResponsavel) || codResponsavel <= 0) {
        return res.status(401).json({ erro: 'Sessão sem responsável vinculado. Entre novamente.' });
    }
    try {
        const result = await pool.query(
            `SELECT E.COD_EMP AS cod_emp,
                    E.NOME_FANTASIA AS nome_fantasia,
                    E.CNPJ AS cnpj,
                    E.PLANO AS plano,
                    RE.CARGO AS cargo
               FROM RESPONSAVEL_EMPRESAS RE
               JOIN EMPRESAS E ON E.COD_EMP = RE.COD_EMP
              WHERE RE.COD_RESPONSAVEL = $1
                AND RE.ATIVO = TRUE
                AND E.ATIVO = TRUE
              ORDER BY E.NOME_FANTASIA`,
            [codResponsavel]
        );
        return res.json({ empresas: result.rows });
    } catch (error) {
        console.error('Erro ao listar empresas do responsável:', error);
        return res.status(500).json({ erro: 'Erro ao listar empresas vinculadas.' });
    }
});

function exigirAdminPerfil(req, res, next) {
    if (req.user?.role !== 'admin') {
        return res.status(403).json({ erro: 'Acesso permitido somente para administradores.' });
    }
    next();
}

app.get('/admin/perfil', auth, exigirAdminPerfil, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT COD_ADMIN AS id, NOME AS nome, USUARIO AS usuario,
                    FOTO_PERFIL AS foto_perfil
               FROM USUARIOS_ADMIN
              WHERE COD_ADMIN = $1 AND ATIVO = TRUE`,
            [req.user.id]
        );
        if (!result.rowCount) return res.status(404).json({ erro: 'Administrador não encontrado.' });
        return res.json({ usuario: result.rows[0] });
    } catch (error) {
        console.error('Erro ao carregar perfil do administrador:', error);
        return res.status(500).json({ erro: 'Erro ao carregar perfil.' });
    }
});

app.put('/admin/perfil', auth, exigirAdminPerfil, async (req, res) => {
    const nome = String(req.body?.nome || '').trim();
    const usuario = String(req.body?.usuario || '').trim();
    const fotoPerfil = req.body?.foto_perfil || null;
    if (!nome || !usuario) return res.status(400).json({ erro: 'Nome e usuário são obrigatórios.' });
    if (fotoPerfil && (!/^data:image\/jpeg;base64,/.test(fotoPerfil) || fotoPerfil.length > 900000)) {
        return res.status(400).json({ erro: 'Foto inválida ou maior que o limite permitido.' });
    }

    try {
        const result = await pool.query(
            `UPDATE USUARIOS_ADMIN
                SET NOME = $1, USUARIO = $2, FOTO_PERFIL = $3
              WHERE COD_ADMIN = $4 AND ATIVO = TRUE
              RETURNING COD_ADMIN AS id, NOME AS nome, USUARIO AS usuario,
                        FOTO_PERFIL AS foto_perfil`,
            [nome, usuario, fotoPerfil, req.user.id]
        );
        if (!result.rowCount) return res.status(404).json({ erro: 'Administrador não encontrado.' });
        return res.json({ usuario: result.rows[0] });
    } catch (error) {
        if (error.code === '23505') return res.status(409).json({ erro: 'Esse nome de usuário já está em uso.' });
        console.error('Erro ao atualizar perfil do administrador:', error);
        return res.status(500).json({ erro: 'Erro ao atualizar perfil.' });
    }
});

app.post('/admin/perfil/senha', auth, exigirAdminPerfil, async (req, res) => {
    const senhaAtual = String(req.body?.senha_atual || '');
    const novaSenha = String(req.body?.nova_senha || '');
    if (!senhaAtual || novaSenha.length < 8) {
        return res.status(400).json({ erro: 'Informe a senha atual e uma nova senha com pelo menos 8 caracteres.' });
    }

    try {
        const atual = await pool.query(
            'SELECT SENHA_HASH FROM USUARIOS_ADMIN WHERE COD_ADMIN = $1 AND ATIVO = TRUE',
            [req.user.id]
        );
        if (!atual.rowCount) return res.status(404).json({ erro: 'Administrador não encontrado.' });
        const senhaCorreta = await bcrypt.compare(senhaAtual, atual.rows[0].senha_hash);
        if (!senhaCorreta) return res.status(401).json({ erro: 'A senha atual está incorreta.' });

        const senhaHash = await bcrypt.hash(novaSenha, 12);
        await pool.query(
            'UPDATE USUARIOS_ADMIN SET SENHA_HASH = $1 WHERE COD_ADMIN = $2',
            [senhaHash, req.user.id]
        );
        return res.json({ sucesso: true });
    } catch (error) {
        console.error('Erro ao alterar senha do administrador:', error);
        return res.status(500).json({ erro: 'Erro ao alterar senha.' });
    }
});

function exigirAdminPerfil(req, res, next) {
    if (req.user?.role !== 'admin') {
        return res.status(403).json({ erro: 'Acesso permitido somente para administradores.' });
    }
    next();
}

app.get('/admin/perfil', auth, exigirAdminPerfil, async (req, res) => {
    try {
        const result = await pool.query(
            `SELECT COD_ADMIN AS id, NOME AS nome, USUARIO AS usuario,
                    FOTO_PERFIL AS foto_perfil
               FROM USUARIOS_ADMIN
              WHERE COD_ADMIN = $1 AND ATIVO = TRUE`,
            [req.user.id]
        );
        if (!result.rowCount) return res.status(404).json({ erro: 'Administrador não encontrado.' });
        return res.json({ usuario: result.rows[0] });
    } catch (error) {
        console.error('Erro ao carregar perfil do administrador:', error);
        return res.status(500).json({ erro: 'Erro ao carregar perfil.' });
    }
});

app.put('/admin/perfil', auth, exigirAdminPerfil, async (req, res) => {
    const nome = String(req.body?.nome || '').trim();
    const usuario = String(req.body?.usuario || '').trim();
    const fotoPerfil = req.body?.foto_perfil || null;
    if (!nome || !usuario) return res.status(400).json({ erro: 'Nome e usuário são obrigatórios.' });
    if (fotoPerfil && (!/^data:image\/jpeg;base64,/.test(fotoPerfil) || fotoPerfil.length > 900000)) {
        return res.status(400).json({ erro: 'Foto inválida ou maior que o limite permitido.' });
    }

    try {
        const result = await pool.query(
            `UPDATE USUARIOS_ADMIN
                SET NOME = $1, USUARIO = $2, FOTO_PERFIL = $3
              WHERE COD_ADMIN = $4 AND ATIVO = TRUE
              RETURNING COD_ADMIN AS id, NOME AS nome, USUARIO AS usuario,
                        FOTO_PERFIL AS foto_perfil`,
            [nome, usuario, fotoPerfil, req.user.id]
        );
        if (!result.rowCount) return res.status(404).json({ erro: 'Administrador não encontrado.' });
        return res.json({ usuario: result.rows[0] });
    } catch (error) {
        if (error.code === '23505') return res.status(409).json({ erro: 'Esse nome de usuário já está em uso.' });
        console.error('Erro ao atualizar perfil do administrador:', error);
        return res.status(500).json({ erro: 'Erro ao atualizar perfil.' });
    }
});

app.post('/admin/perfil/senha', auth, exigirAdminPerfil, async (req, res) => {
    const senhaAtual = String(req.body?.senha_atual || '');
    const novaSenha = String(req.body?.nova_senha || '');
    if (!senhaAtual || novaSenha.length < 8) {
        return res.status(400).json({ erro: 'Informe a senha atual e uma nova senha com pelo menos 8 caracteres.' });
    }

    try {
        const atual = await pool.query(
            'SELECT SENHA_HASH FROM USUARIOS_ADMIN WHERE COD_ADMIN = $1 AND ATIVO = TRUE',
            [req.user.id]
        );
        if (!atual.rowCount) return res.status(404).json({ erro: 'Administrador não encontrado.' });
        const senhaCorreta = await bcrypt.compare(senhaAtual, atual.rows[0].senha_hash);
        if (!senhaCorreta) return res.status(401).json({ erro: 'A senha atual está incorreta.' });

        const senhaHash = await bcrypt.hash(novaSenha, 12);
        await pool.query(
            'UPDATE USUARIOS_ADMIN SET SENHA_HASH = $1 WHERE COD_ADMIN = $2',
            [senhaHash, req.user.id]
        );
        return res.json({ sucesso: true });
    } catch (error) {
        console.error('Erro ao alterar senha do administrador:', error);
        return res.status(500).json({ erro: 'Erro ao alterar senha.' });
    }
});


app.get('/cliente/termos/status', auth, async (req, res) => {
    if (req.user?.role !== 'cliente') {
        return res.status(403).json({
            erro: 'Acesso permitido somente para clientes.'
        });
    }

    const codResponsavel = Number(req.user.id);
    const codEmp = Number(req.user.cod_emp);

    if (!codResponsavel || !codEmp) {
        return res.status(401).json({
            erro: 'Sessão inválida.'
        });
    }

    try {
        const result = await pool.query(
            `SELECT
                T.ID AS id_termo,
                T.VERSAO AS versao,
                T.TITULO AS titulo,
                T.CONTEUDO AS conteudo,
                T.DATA_VIGENCIA AS data_vigencia,
                A.ACEITO_EM AS aceito_em
             FROM TERMOS_VERSOES T
             LEFT JOIN ACEITES_TERMOS A
               ON A.ID_TERMO = T.ID
              AND A.COD_EMP = $1
              AND A.ACEITO = TRUE
             WHERE T.ATIVO = TRUE
             ORDER BY T.DATA_VIGENCIA DESC
             LIMIT 1`,
            [codEmp]
        );

        if (!result.rowCount) {
            return res.json({
                possui_termo: false,
                precisa_aceitar: false
            });
        }

        const termo = result.rows[0];

        const aceite = await pool.query(
            `SELECT ID, ACEITO_EM
             FROM ACEITES_TERMOS
             WHERE COD_RESPONSAVEL = $1
               AND COD_EMP = $2
               AND ID_TERMO = $3
               AND ACEITO = TRUE`,
            [codResponsavel, codEmp, termo.id_termo]
        );

        return res.json({
            possui_termo: true,
            precisa_aceitar: aceite.rowCount === 0,
            termo,
            aceite: aceite.rows[0] || null
        });

    } catch (error) {
        console.error('Erro ao verificar aceite:', error);

        return res.status(500).json({
            erro: 'Erro ao verificar concordância.'
        });
    }
});



app.post('/cliente/termos/aceitar', auth, async (req, res) => {
    if (req.user?.role !== 'cliente') {
        return res.status(403).json({
            erro: 'Acesso permitido somente para clientes.'
        });
    }

    const codResponsavel = Number(req.user.id);
    const codEmp = Number(req.user.cod_emp);

    if (!codResponsavel || !codEmp) {
        return res.status(401).json({
            erro: 'Sessão inválida.'
        });
    }

    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        const vinculo = await client.query(
            `SELECT 1
             FROM RESPONSAVEL_EMPRESAS
             WHERE COD_RESPONSAVEL = $1
               AND COD_EMP = $2
               AND ATIVO = TRUE`,
            [codResponsavel, codEmp]
        );

        if (!vinculo.rowCount) {
            await client.query('ROLLBACK');

            return res.status(403).json({
                erro: 'Você não possui acesso a esta empresa.'
            });
        }

        const termo = await client.query(
            `SELECT ID, VERSAO
             FROM TERMOS_VERSOES
             WHERE ATIVO = TRUE
             ORDER BY DATA_VIGENCIA DESC
             LIMIT 1`
        );

        if (!termo.rowCount) {
            await client.query('ROLLBACK');

            return res.status(404).json({
                erro: 'Nenhum termo vigente encontrado.'
            });
        }

        const idTermo = termo.rows[0].id;

        const aceite = await client.query(
            `INSERT INTO ACEITES_TERMOS
                (COD_RESPONSAVEL, COD_EMP, ID_TERMO,
                 ACEITO, IP, USER_AGENT)
             VALUES ($1, $2, $3, TRUE, $4, $5)
             ON CONFLICT (COD_RESPONSAVEL, COD_EMP, ID_TERMO)
             DO NOTHING
             RETURNING ID, ACEITO_EM`,
            [
                codResponsavel,
                codEmp,
                idTermo,
                req.ip,
                req.get('user-agent') || null
            ]
        );

        await client.query('COMMIT');

        return res.json({
            sucesso: true,
            mensagem: 'Concordância registrada com sucesso.',
            versao: termo.rows[0].versao,
            aceite: aceite.rows[0] || null
        });

    } catch (error) {
        await client.query('ROLLBACK');

        console.error('Erro ao registrar aceite:', error);

        return res.status(500).json({
            erro: 'Erro ao registrar concordância.'
        });

    } finally {
        client.release();
    }
});

app.post('/admin/empresas/:codEmp/acessar-portal', auth, async (req, res) => {
    if (req.user?.role !== 'admin') {
        return res.status(403).json({ erro: 'Acesso permitido somente para administradores.' });
    }

    const codEmp = Number(req.params.codEmp);
    if (!Number.isInteger(codEmp) || codEmp <= 0) {
        return res.status(400).json({ erro: 'Código da empresa inválido.' });
    }

    try {
        const resultado = await pool.query(
            `SELECT
                E.COD_EMP AS cod_emp,
                E.CNPJ AS cnpj,
                E.NOME_FANTASIA AS nome_fantasia,
                E.PLANO AS plano,
                R.COD_RESPONSAVEL AS cod_responsavel,
                R.USUARIO AS usuario,
                R.EMAIL AS email,
                RE.CARGO AS cargo
             FROM RESPONSAVEL_EMPRESAS RE
             JOIN RESPONSAVEIS R ON R.COD_RESPONSAVEL = RE.COD_RESPONSAVEL
             JOIN EMPRESAS E ON E.COD_EMP = RE.COD_EMP
             WHERE E.COD_EMP = $1
               AND E.ATIVO = TRUE
               AND R.ATIVO = TRUE
               AND RE.ATIVO = TRUE
             ORDER BY
               CASE WHEN LOWER(RE.CARGO) = 'administrador' THEN 0 ELSE 1 END,
               R.COD_RESPONSAVEL
             LIMIT 1`,
            [codEmp]
        );

        if (!resultado.rowCount) {
            return res.status(404).json({
                erro: 'Não há responsável ativo vinculado a esta empresa.'
            });
        }

        const acesso = resultado.rows[0];
        const token = jwt.sign(
            {
                id: acesso.cod_responsavel,
                usuario: acesso.usuario,
                role: 'cliente',
                cod_emp: acesso.cod_emp,
                admin_impersonacao: true,
                admin_id: req.user.id
            },
            process.env.JWT_SECRET,
            { expiresIn: '30m' }
        );

        console.info(
            `Admin ${req.user.id} acessou o portal da empresa ${acesso.cod_emp} (${req.ip})`
        );

        return res.json({
            token,
            user: {
                id: acesso.cod_responsavel,
                usuario: acesso.usuario,
                email: acesso.email
            },
            empresa: {
                cod_emp: acesso.cod_emp,
                cnpj: acesso.cnpj,
                nome_fantasia: acesso.nome_fantasia,
                plano: acesso.plano
            }
        });
    } catch (error) {
        console.error('Erro ao gerar acesso ao portal:', error);
        return res.status(500).json({ erro: 'Não foi possível acessar o portal da empresa.' });
    }
});


