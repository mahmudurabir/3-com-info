import React, { useState, useEffect } from 'react';
import { 
  Product, 
  ProductCategory, 
  AdminAccount, 
  AuditLogEntry, 
  AuditActionType,
  RepairServiceTariff,
  PrintPricingSettings,
  MoneyTransferPartner,
  StoreSettings,
  ServiceSlideItem,
  CustomerRequest
} from '../types';
import { authService } from '../services/authService';
import { AuditTrailView } from './AuditTrailView';
import { AdminAccountsView } from './AdminAccountsView';
import { AdminRepairsView } from './admin/AdminRepairsView';
import { AdminPrintPricingView } from './admin/AdminPrintPricingView';
import { AdminMoneyTransferView } from './admin/AdminMoneyTransferView';
import { AdminSliderView } from './admin/AdminSliderView';
import { AdminStoreSettingsView } from './admin/AdminStoreSettingsView';
import { AdminRequestsView } from './admin/AdminRequestsView';
import { AdminSecurityView } from './admin/AdminSecurityView';
import { 
  ShieldAlert,
  X, 
  Plus, 
  Edit3, 
  Trash2, 
  Save, 
  RotateCcw, 
  Search, 
  CheckCircle2, 
  Lock, 
  LogIn, 
  ShieldCheck, 
  Eye, 
  EyeOff, 
  LogOut, 
  KeyRound, 
  Tag, 
  FolderPlus, 
  AlertCircle,
  Package,
  History,
  Users,
  ArrowRight,
  Wrench,
  Printer,
  Send,
  SlidersHorizontal,
  Settings,
  Inbox,
  Copy,
  Smartphone
} from 'lucide-react';

interface ProductBackendModalProps {
  isOpen: boolean;
  onClose: () => void;
  products: Product[];
  categories: string[];
  onAddProduct: (product: Product) => void;
  onUpdateProduct: (product: Product) => void;
  onDeleteProduct: (id: string) => void;
  onResetProducts: () => void;
  onAddCategory: (newCategory: string) => boolean;
  onDeleteCategory?: (category: string) => void;

  // Full dynamic administration props
  repairTariffs: RepairServiceTariff[];
  onUpdateRepairTariffs: (tariffs: RepairServiceTariff[]) => void;
  onResetRepairTariffs?: () => void;

  printPricing: PrintPricingSettings;
  onUpdatePrintPricing: (pricing: PrintPricingSettings) => void;
  onResetPrintPricing?: () => void;

  moneyPartners: MoneyTransferPartner[];
  onUpdateMoneyPartners: (partners: MoneyTransferPartner[]) => void;
  onResetMoneyPartners?: () => void;

  sliderItems: ServiceSlideItem[];
  onUpdateSliderItems: (items: ServiceSlideItem[]) => void;
  onResetSliderItems?: () => void;

  storeSettings: StoreSettings;
  onUpdateStoreSettings: (settings: StoreSettings) => void;
  onResetStoreSettings?: () => void;

  // Customer Requests & Orders Inbox
  customerRequests?: CustomerRequest[];
  onUpdateCustomerRequestStatus?: (id: string, status: CustomerRequest['status']) => void;
  onDeleteCustomerRequest?: (id: string) => void;
  currentUser?: AdminAccount | null;
  onCurrentUserChange?: (admin: AdminAccount | null) => void;
}

// Legacy browser admin/audit storage keys are purged by authService on startup.
export const ProductBackendModal: React.FC<ProductBackendModalProps> = ({
  isOpen,
  onClose,
  products,
  categories,
  onAddProduct,
  onUpdateProduct,
  onDeleteProduct,
  onResetProducts,
  onAddCategory,
  onDeleteCategory,
  repairTariffs,
  onUpdateRepairTariffs,
  onResetRepairTariffs,
  printPricing,
  onUpdatePrintPricing,
  onResetPrintPricing,
  moneyPartners,
  onUpdateMoneyPartners,
  onResetMoneyPartners,
  sliderItems,
  onUpdateSliderItems,
  onResetSliderItems,
  storeSettings,
  onUpdateStoreSettings,
  onResetStoreSettings,
  customerRequests = [],
  onUpdateCustomerRequestStatus = () => {},
  onDeleteCustomerRequest = () => {},
  currentUser = null,
  onCurrentUserChange = () => {}
}) => {
  // Registered Admin Accounts (server-fetched for authorized managers/super-admins only)
  const [admins, setAdmins] = useState<AdminAccount[]>([]);

  // Audit Logs (server-fetched for authorized managers/super-admins only)
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);

  // Active Admin
  const [currentAdmin, setCurrentAdmin] = useState<AdminAccount | null>(currentUser);

  // Authentication State
  const [isAuthenticated, setIsAuthenticated] = useState<boolean>(!!currentUser);

  // First-Run Super Admin Setup State (when database has zero admins yet)
  const [needsSetup, setNeedsSetup] = useState<boolean>(false);
  const [setupName, setSetupName] = useState('');
  const [setupIdentifier, setSetupIdentifier] = useState('');
  const [setupPassword, setSetupPassword] = useState('');

  // Sub-navigation inside Authenticated Backend
  type BackendTab = 
    | 'requests'
    | 'products' 
    | 'repairs' 
    | 'print' 
    | 'money' 
    | 'slider' 
    | 'settings' 
    | 'categories' 
    | 'audit' 
    | 'admins'
    | 'security';
  const [activeBackendTab, setActiveBackendTab] = useState<BackendTab>('requests');

  // Login Form States
  const [loginUser, setLoginUser] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  // 2FA / MFA States
  const [requireMfa, setRequireMfa] = useState(false);
  const [mfaChallengeToken, setMfaChallengeToken] = useState<string | null>(null);
  const [mfaCode, setMfaCode] = useState('');
  const [mfaSetupRequired, setMfaSetupRequired] = useState(false);
  const [mfaSetupData, setMfaSetupData] = useState<{
    secret: string;
    otpauthUrl: string;
    recoveryCodes: string[];
  } | null>(null);
  const [mfaSetupCode, setMfaSetupCode] = useState('');
  const [mfaSavedRecoveryConfirmed, setMfaSavedRecoveryConfirmed] = useState(false);
  const [mfaSetupLoading, setMfaSetupLoading] = useState(false);

  // Password Reset Flow States
  const [isResettingPassword, setIsResettingPassword] = useState(false);
  const [resetIdentifier, setResetIdentifier] = useState('');
  const [resetTokenInput, setResetTokenInput] = useState('');
  const [resetNewPassword, setResetNewPassword] = useState('');
  const [resetStatusMsg, setResetStatusMsg] = useState<string | null>(null);
  const [resetErrorMsg, setResetErrorMsg] = useState<string | null>(null);
  const [isResetTokenStep, setIsResetTokenStep] = useState(false);

  // Sync external currentUser if provided
  useEffect(() => {
    if (currentUser) {
      setCurrentAdmin(currentUser);
      setIsAuthenticated(true);
    }
  }, [currentUser]);

  // Initiate mandatory TOTP 2FA enrollment
  const startMandatoryMfaSetup = async () => {
    setMfaSetupLoading(true);
    setLoginError(null);
    const setupRes = await authService.setupMfa();
    setMfaSetupLoading(false);
    if (setupRes.success && setupRes.secret && setupRes.otpauthUrl) {
      setMfaSetupData({
        secret: setupRes.secret,
        otpauthUrl: setupRes.otpauthUrl,
        recoveryCodes: setupRes.recoveryCodes || []
      });
    } else {
      setLoginError(setupRes.error || 'Impossible de préparer la double authentification 2FA.');
    }
  };

  // Synchronize central database session whenever modal is opened
  useEffect(() => {
    if (isOpen) {
      setLoginUser('');
      setLoginPassword('');
      setLoginError(null);
      setRequireMfa(false);
      setIsResettingPassword(false);

      authService.checkSetupStatus().then((setupNeeded) => {
        setNeedsSetup(setupNeeded);
      });

      // Verify central session token across devices & reloads
      authService.verifySession().then((session) => {
        if (session.valid && session.admin) {
          setCurrentAdmin(session.admin);
          if (session.mfaSetupRequired) {
            setMfaSetupRequired(true);
            setIsAuthenticated(false);
            void startMandatoryMfaSetup();
            return;
          }

          setMfaSetupRequired(false);
          setIsAuthenticated(true);
          onCurrentUserChange(session.admin);

          if (session.admin.role === 'Super Admin' || session.admin.role === 'Store Manager') {
            authService.fetchAdmins().then((centralAdmins) => {
              if (centralAdmins && centralAdmins.length > 0) {
                setAdmins(centralAdmins);
              }
            });
            authService.fetchAuditLogs().then((logs) => {
              if (logs && logs.length > 0) {
                setAuditLogs(logs);
              }
            });
          }
        }
      });
    }
  }, [isOpen]);

  // Category Management States
  const [isManagingCategories, setIsManagingCategories] = useState(false);
  const [newCategoryName, setNewCategoryName] = useState('');
  const [categoryError, setCategoryError] = useState<string | null>(null);

  // Search & Filters for Products
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('All');
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [isAddingNew, setIsAddingNew] = useState(false);

  // Form states for Add / Edit Product
  const [formName, setFormName] = useState('');
  const [formCategory, setFormCategory] = useState<ProductCategory>(categories[0] || 'Téléphones mobiles');
  const [formBrand, setFormBrand] = useState('');
  const [formPrice, setFormPrice] = useState<number>(99);
  const [formOriginalPrice, setFormOriginalPrice] = useState<number>(0);
  const [formStock, setFormStock] = useState<number>(5);
  const [formImage, setFormImage] = useState('');
  const [formGalleryImages, setFormGalleryImages] = useState('');
  const [formDescription, setFormDescription] = useState('');
  const [formLongDescription, setFormLongDescription] = useState('');
  const [formCondition, setFormCondition] = useState('Neuf sous blister');
  const [formSpecs, setFormSpecs] = useState('');
  const [formWarranty, setFormWarranty] = useState('Garantie 12 mois');
  const [formFeatured, setFormFeatured] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Inline Quick Category Add inside product form
  const [isQuickAddingCat, setIsQuickAddingCat] = useState(false);
  const [quickCatInput, setQuickCatInput] = useState('');

  if (!isOpen) return null;

  const showFeedback = (msg: string) => {
    setFeedback(msg);
    setTimeout(() => setFeedback(null), 3500);
  };

  // Helper to record an audit action
  const logAudit = (
    action: AuditActionType,
    summary: string,
    details?: string,
    targetItemName?: string,
    actingAdminOverride?: AdminAccount
  ) => {
    const admin = actingAdminOverride || currentAdmin;
    if (!admin) return;

    const now = new Date();
    const formatted = now.toLocaleString('en-GB', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    });

    const newEntry: AuditLogEntry = {
      id: 'audit-' + Date.now() + '-' + crypto.randomUUID().slice(0, 8),
      timestamp: now.toISOString(),
      formattedTime: formatted,
      adminId: admin.id,
      adminUsername: admin.username,
      adminName: admin.name,
      adminRole: admin.role,
      action,
      summary,
      details,
      targetItemName
    };

    setAuditLogs((prev) => [newEntry, ...prev]);
    authService.recordAuditLog(newEntry);
  };

  // Handle Admin Login across all registered accounts via central backend
  const executeLogin = async (userToLogin: string, passToLogin: string) => {
    setLoginError(null);
    const sanitizedUser = (userToLogin || '').trim();
    const sanitizedPass = (passToLogin || '').trim();

    try {
      const res = await authService.login(sanitizedUser, sanitizedPass);

      if (res.requireMfa && res.mfaChallengeToken) {
        setRequireMfa(true);
        setMfaChallengeToken(res.mfaChallengeToken);
        setLoginError(null);
        return;
      }

      if (res.success && res.admin) {
        setCurrentAdmin(res.admin);
        setLoginPassword('');
        setLoginError(null);

        if (res.mfaSetupRequired) {
          setMfaSetupRequired(true);
          setIsAuthenticated(false);
          await startMandatoryMfaSetup();
          return;
        }

        setMfaSetupRequired(false);
        setIsAuthenticated(true);
        onCurrentUserChange(res.admin);

        // Refresh central admins & audit logs if authorized
        if (res.admin.role === 'Super Admin' || res.admin.role === 'Store Manager') {
          const [centralAdmins, logs] = await Promise.all([
            authService.fetchAdmins(),
            authService.fetchAuditLogs()
          ]);
          if (centralAdmins.length > 0) setAdmins(centralAdmins);
          if (logs.length > 0) setAuditLogs(logs);
        }

        showFeedback(`Bienvenue, ${res.admin.name} ! (${res.admin.role})`);
        return;
      } else {
        setLoginError(res.error || 'Identifiant ou mot de passe incorrect.');
      }
    } catch {
      setLoginError('Erreur de communication avec le serveur central.');
    }
  };

  // Handle First-Run Super Admin Setup
  const handleBootstrapSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError(null);
    if (!setupIdentifier.trim() || setupPassword.trim().length < 8) {
      setLoginError('Veuillez saisir un identifiant et un mot de passe d\'au moins 8 caractères.');
      return;
    }

    const res = await authService.bootstrapAdmin(setupIdentifier, setupPassword, setupName);
    if (res.success && res.admin) {
      setNeedsSetup(false);
      setSetupName('');
      setSetupIdentifier('');
      setSetupPassword('');
      setCurrentAdmin(res.admin);

      if (res.mfaSetupRequired) {
        setMfaSetupRequired(true);
        setIsAuthenticated(false);
        await startMandatoryMfaSetup();
        return;
      }

      setMfaSetupRequired(false);
      setIsAuthenticated(true);
      onCurrentUserChange(res.admin);
      const centralAdmins = await authService.fetchAdmins();
      if (centralAdmins.length > 0) setAdmins(centralAdmins);
      showFeedback(`Compte Super Admin créé avec succès ! Bienvenue, ${res.admin.name}`);
    } else {
      setLoginError(res.error || 'Erreur lors de la configuration initiale.');
    }
  };

  // Handle Mandatory 2FA TOTP Enrollment Confirmation
  const handleConfirmMandatoryMfa = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError(null);
    if (!mfaSavedRecoveryConfirmed) {
      setLoginError('Veuillez confirmer avoir enregistré vos codes de secours en lieu sûr.');
      return;
    }
    if (!mfaSetupCode.trim()) {
      setLoginError('Veuillez saisir le code à 6 chiffres de votre application 2FA.');
      return;
    }

    const res = await authService.confirmMfa(mfaSetupCode.trim());
    if (res.success && res.admin) {
      setCurrentAdmin(res.admin);
      setMfaSetupRequired(false);
      setMfaSetupData(null);
      setMfaSetupCode('');
      setMfaSavedRecoveryConfirmed(false);
      setIsAuthenticated(true);
      onCurrentUserChange(res.admin);

      if (res.admin.role === 'Super Admin' || res.admin.role === 'Store Manager') {
        const [centralAdmins, logs] = await Promise.all([
          authService.fetchAdmins(),
          authService.fetchAuditLogs()
        ]);
        if (centralAdmins.length > 0) setAdmins(centralAdmins);
        if (logs.length > 0) setAuditLogs(logs);
      }

      showFeedback(`Double authentification 2FA activée ! Bienvenue, ${res.admin.name}`);
    } else {
      setLoginError(res.error || 'Code de validation 2FA incorrect.');
    }
  };

  // Handle MFA 2FA Submission
  const handleMfaSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mfaChallengeToken || !mfaCode.trim()) {
      setLoginError('Veuillez saisir votre code 2FA à 6 chiffres ou un code de secours.');
      return;
    }
    setLoginError(null);

    try {
      const res = await authService.verifyMfa(mfaChallengeToken, mfaCode.trim());
      if (res.success && res.admin) {
        setCurrentAdmin(res.admin);
        setIsAuthenticated(true);
        onCurrentUserChange(res.admin);
        setRequireMfa(false);
        setMfaChallengeToken(null);
        setMfaCode('');
        setLoginPassword('');

        if (res.admin.role === 'Super Admin' || res.admin.role === 'Store Manager') {
          const [centralAdmins, logs] = await Promise.all([
            authService.fetchAdmins(),
            authService.fetchAuditLogs()
          ]);
          if (centralAdmins.length > 0) setAdmins(centralAdmins);
          if (logs.length > 0) setAuditLogs(logs);
        }

        showFeedback(`Authentification 2FA réussie ! Bienvenue, ${res.admin.name}`);
      } else {
        setLoginError(res.error || 'Code de vérification MFA incorrect.');
      }
    } catch {
      setLoginError('Erreur réseau lors de la validation du code.');
    }
  };

  // Password reset request
  const handleForgotPasswordRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setResetStatusMsg(null);
    setResetErrorMsg(null);
    if (!resetIdentifier.trim()) {
      setResetErrorMsg('Veuillez saisir votre adresse e-mail ou identifiant.');
      return;
    }

    const res = await authService.forgotPassword(resetIdentifier.trim());
    if (res.success) {
      setResetStatusMsg(res.message);
      setIsResetTokenStep(true);
    } else {
      setResetErrorMsg(res.message || 'Erreur lors de la demande.');
    }
  };

  // Password reset confirmation
  const handlePasswordResetConfirm = async (e: React.FormEvent) => {
    e.preventDefault();
    setResetStatusMsg(null);
    setResetErrorMsg(null);

    if (!resetTokenInput.trim() || !resetNewPassword.trim()) {
      setResetErrorMsg('Veuillez saisir le jeton et votre nouveau mot de passe.');
      return;
    }

    if (resetNewPassword.trim().length < 8) {
      setResetErrorMsg('Le nouveau mot de passe doit comporter au moins 8 caractères.');
      return;
    }

    const res = await authService.resetPassword(resetTokenInput.trim(), resetNewPassword.trim());
    if (res.success) {
      setResetStatusMsg('Mot de passe mis à jour ! Vous pouvez maintenant vous connecter.');
      setTimeout(() => {
        setIsResettingPassword(false);
        setIsResetTokenStep(false);
        setResetIdentifier('');
        setResetTokenInput('');
        setResetNewPassword('');
        setResetStatusMsg(null);
      }, 2500);
    } else {
      setResetErrorMsg(res.error || 'Échec de la réinitialisation.');
    }
  };

  // Handle Admin Login form submit
  const handleLoginSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    executeLogin(loginUser, loginPassword);
  };

  // Handle Logout & End Session
  const handleLogout = () => {
    if (currentAdmin && isAuthenticated && !mfaSetupRequired) {
      logAudit(
        'LOGOUT',
        `Déconnexion du portail d'administration`,
        `Utilisateur : ${currentAdmin.name} (@${currentAdmin.username})`
      );
    }
    authService.clearSession();
    setIsAuthenticated(false);
    setMfaSetupRequired(false);
    setMfaSetupData(null);
    setMfaSetupCode('');
    setMfaSavedRecoveryConfirmed(false);
    setCurrentAdmin(null);
    onCurrentUserChange(null);
    setLoginPassword('');
    setEditingProduct(null);
    setIsAddingNew(false);
    setIsManagingCategories(false);
    setActiveBackendTab('requests');
  };

  // Handle Modal Close (resets active state)
  const handleModalClose = () => {
    onClose();
  };

  // Handle Add New Admin Account to central database
  const handleAddAdminAccount = async (newAdmin: AdminAccount): Promise<boolean> => {
    try {
      const res = await authService.createAdmin(newAdmin);
      if (res.success && res.admin) {
        setAdmins((prev) => [...prev, res.admin!]);
        logAudit(
          'CREATE_ADMIN',
          `Création centralisée du compte "@${res.admin.username}" (${res.admin.name})`,
          `Rôle : ${res.admin.role} • E-mail : ${res.admin.email}`
        );
        showFeedback(`Compte administrateur @${res.admin.username} synchronisé avec succès !`);
        return true;
      } else {
        showFeedback(res.error || 'Erreur lors de la création du compte.');
        return false;
      }
    } catch {
      return false;
    }
  };

  // Handle Delete Admin Account in central database
  const handleDeleteAdminAccount = async (adminId: string): Promise<boolean> => {
    const target = admins.find((a) => a.id === adminId);
    if (!target) return false;
    if (target.username === 'admin' || target.email.toLowerCase() === '3communesinfo@gmail.com') {
      showFeedback('Impossible de supprimer le Super Admin permanent (3communesinfo@gmail.com).');
      return false;
    }
    if (target.id === currentAdmin?.id) {
      showFeedback('Impossible de supprimer votre compte actuellement connecté.');
      return false;
    }

    try {
      const res = await authService.deleteAdmin(adminId);
      if (res.success) {
        setAdmins((prev) => prev.filter((a) => a.id !== adminId));
        logAudit(
          'DELETE_ADMIN',
          `Suppression centralisée du compte "@${target.username}" (${target.name})`,
          `Rôle : ${target.role} • E-mail : ${target.email}`
        );
        showFeedback(`Compte administrateur @${target.username} supprimé.`);
        return true;
      } else {
        showFeedback(res.error || 'Erreur lors de la suppression.');
        return false;
      }
    } catch {
      return false;
    }
  };

  // Handle Add New Category
  const handleAddCategorySubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setCategoryError(null);
    const trimmed = newCategoryName.trim();
    if (!trimmed) {
      setCategoryError('Category name cannot be empty.');
      return;
    }

    const success = onAddCategory(trimmed);
    if (success) {
      logAudit(
        'ADD_CATEGORY',
        `Created new store category "${trimmed}"`,
        `Added by ${currentAdmin?.name || 'Admin'}`
      );
      showFeedback(`Category "${trimmed}" created successfully!`);
      setNewCategoryName('');
      setCategoryError(null);
    } else {
      setCategoryError(`Category "${trimmed}" already exists.`);
    }
  };

  // Handle Delete Category
  const handleDeleteCategoryWithLog = (catToDelete: string) => {
    if (onDeleteCategory) {
      onDeleteCategory(catToDelete);
      logAudit(
        'DELETE_CATEGORY',
        `Deleted store category "${catToDelete}"`,
        `Removed by ${currentAdmin?.name || 'Admin'}`
      );
      showFeedback(`Category "${catToDelete}" deleted.`);
    }
  };

  // Quick inline category add inside the product form
  const handleQuickAddCategory = () => {
    const trimmed = quickCatInput.trim();
    if (!trimmed) return;
    const success = onAddCategory(trimmed);
    if (success) {
      setFormCategory(trimmed);
      setQuickCatInput('');
      setIsQuickAddingCat(false);
      logAudit(
        'ADD_CATEGORY',
        `Created new store category "${trimmed}"`,
        `Quick-added inside product form`
      );
      showFeedback(`Category "${trimmed}" created & selected!`);
    } else {
      showFeedback(`Category "${trimmed}" already exists!`);
    }
  };

  const handleStartEdit = (p: Product) => {
    setEditingProduct(p);
    setIsAddingNew(false);
    setFormName(p.name);
    setFormCategory(p.category);
    setFormBrand(p.brand);
    setFormPrice(p.price);
    setFormOriginalPrice(p.originalPrice || 0);
    setFormStock(p.stock);
    setFormImage(p.image);
    setFormGalleryImages(p.images && p.images.length > 0 ? p.images.join('\n') : p.image);
    setFormDescription(p.description);
    setFormLongDescription(p.longDescription || p.description);
    setFormCondition(p.condition || 'Brand New Sealed Box');
    setFormSpecs(p.specs.join(', '));
    setFormWarranty(p.warranty || '12-Month Warranty');
    setFormFeatured(Boolean(p.featured));
  };

  const handleStartAdd = () => {
    setIsAddingNew(true);
    setEditingProduct(null);
    setFormName('');
    setFormCategory(categories[0] || 'Téléphones mobiles');
    setFormBrand('Marque');
    setFormPrice(49);
    setFormOriginalPrice(0);
    setFormStock(5);
    setFormImage('https://images.unsplash.com/photo-1511707171634-5f897ff02aa9?auto=format&fit=crop&w=800&q=80');
    setFormGalleryImages('https://images.unsplash.com/photo-1511707171634-5f897ff02aa9?auto=format&fit=crop&w=800&q=80');
    setFormDescription('Produit certifié et testé en magasin.');
    setFormLongDescription('Article neuf ou reconditionné certifié, soigneusement inspecté par l\'équipe 3 Communes Informatique. Retrait express au comptoir à Romainville.');
    setFormCondition('Neuf sous blister');
    setFormSpecs('Garantie magasin, Produit conforme, Compatibilité universelle');
    setFormWarranty('Garantie 12 mois');
    setFormFeatured(false);
  };

  const handleSaveProduct = (e: React.FormEvent) => {
    e.preventDefault();
    if (!formName.trim()) return;

    const specsArray = formSpecs
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const parsedImages = formGalleryImages
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter((s) => s.startsWith('http'));
    const finalImages = parsedImages.length > 0 ? parsedImages : (formImage.trim() ? [formImage.trim()] : []);
    const mainImg = finalImages[0] || formImage.trim() || 'https://images.unsplash.com/photo-1511707171634-5f897ff02aa9?auto=format&fit=crop&w=800&q=80';

    if (isAddingNew) {
      const newProduct: Product = {
        id: 'prod-' + Date.now(),
        name: formName.trim(),
        category: formCategory,
        brand: formBrand.trim() || '3CI',
        price: Number(formPrice),
        originalPrice: formOriginalPrice > 0 ? Number(formOriginalPrice) : undefined,
        stock: Number(formStock),
        image: mainImg,
        images: finalImages,
        description: formDescription.trim(),
        longDescription: formLongDescription.trim() || formDescription.trim(),
        condition: formCondition,
        specs: specsArray.length ? specsArray : ['Brand new item in box'],
        warranty: formWarranty.trim(),
        featured: formFeatured
      };
      onAddProduct(newProduct);
      logAudit(
        'ADD_PRODUCT',
        `Added new product "${newProduct.name}" in category "${newProduct.category}"`,
        `Price: €${newProduct.price.toFixed(2)} • Stock: ${newProduct.stock} units • Brand: ${newProduct.brand}`,
        newProduct.name
      );
      showFeedback('Product added to inventory successfully!');
      setIsAddingNew(false);
    } else if (editingProduct) {
      const updatedProduct: Product = {
        ...editingProduct,
        name: formName.trim(),
        category: formCategory,
        brand: formBrand.trim(),
        price: Number(formPrice),
        originalPrice: formOriginalPrice > 0 ? Number(formOriginalPrice) : undefined,
        stock: Number(formStock),
        image: mainImg,
        images: finalImages,
        description: formDescription.trim(),
        longDescription: formLongDescription.trim() || formDescription.trim(),
        condition: formCondition,
        specs: specsArray.length ? specsArray : editingProduct.specs,
        warranty: formWarranty.trim(),
        featured: formFeatured
      };
      onUpdateProduct(updatedProduct);

      // Detailed change tracking
      const changesList: string[] = [];
      if (editingProduct.price !== updatedProduct.price) {
        changesList.push(`Price: €${updatedProduct.price} (was €${editingProduct.price})`);
      }
      if (editingProduct.stock !== updatedProduct.stock) {
        changesList.push(`Stock: ${updatedProduct.stock} (was ${editingProduct.stock})`);
      }
      if (editingProduct.category !== updatedProduct.category) {
        changesList.push(`Category: ${updatedProduct.category} (was ${editingProduct.category})`);
      }
      if (editingProduct.warranty !== updatedProduct.warranty) {
        changesList.push(`Warranty: ${updatedProduct.warranty}`);
      }

      logAudit(
        'UPDATE_PRODUCT',
        `Updated product "${updatedProduct.name}"`,
        changesList.length > 0 ? changesList.join(' • ') : 'General details updated',
        updatedProduct.name
      );
      showFeedback(`Product "${updatedProduct.name}" updated!`);
      setEditingProduct(null);
    }
  };

  const handleDeleteProductWithLog = (p: Product) => {
    if (window.confirm(`Delete product "${p.name}"?`)) {
      onDeleteProduct(p.id);
      logAudit(
        'DELETE_PRODUCT',
        `Deleted product "${p.name}"`,
        `Category: ${p.category} • Price was €${p.price} • Stock was ${p.stock}`,
        p.name
      );
      showFeedback(`Product "${p.name}" deleted.`);
    }
  };

  const handleResetCatalogWithLog = () => {
    if (window.confirm('Reset catalog back to initial defaults?')) {
      onResetProducts();
      logAudit(
        'RESET_PRODUCTS',
        `Reset product catalog to factory defaults`,
        `Restored initial inventory catalog`
      );
      showFeedback('Catalog reset to defaults.');
    }
  };

  const filteredProducts = products.filter((p) => {
    const matchesCategory = selectedCategory === 'All' || p.category === selectedCategory;
    const matchesSearch = 
      p.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
      p.brand.toLowerCase().includes(searchTerm.toLowerCase());
    return matchesCategory && matchesSearch;
  });

  // Current admin initials
  const currentInitials = currentAdmin?.name
    ? currentAdmin.name
        .split(' ')
        .map((n) => n[0])
        .slice(0, 2)
        .join('')
        .toUpperCase()
    : 'AD';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-black/60 backdrop-blur-xs overflow-y-auto overscroll-contain">
      <div className={`bg-white rounded-3xl w-full shadow-2xl border border-emerald-200 overflow-hidden my-auto flex flex-col max-h-[92vh] ${
        !isAuthenticated ? 'max-w-xl' : 'max-w-6xl'
      }`}>
        
        {/* ============================================================ */}
        {/* VIEW 1: LOCKED STATE / MULTI-ADMIN LOGIN FORM */}
        {/* ============================================================ */}
        {!isAuthenticated || mfaSetupRequired ? (
          <div className="p-5 sm:p-8 flex flex-col items-center space-y-5 max-w-xl mx-auto w-full text-center overflow-y-auto max-h-[92vh] overscroll-contain">
            
            {/* Header Badge */}
            <div className="w-16 h-16 rounded-2xl bg-emerald-50 border border-emerald-200 text-[#3f704d] flex items-center justify-center shadow-xs">
              <Lock className="w-8 h-8" />
            </div>

            <div className="space-y-1.5">
              <div className="inline-flex items-center space-x-1.5 bg-emerald-100/80 text-emerald-900 px-3 py-1 rounded-full text-xs font-semibold">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-800" />
                <span>Espace Protégé Multi-Administrateurs</span>
              </div>
              <h2 className="text-2xl sm:text-3xl font-extrabold text-gray-900">
                Connexion Administration Boutique
              </h2>
              <p className="text-xs text-gray-600 max-w-md mx-auto leading-relaxed">
                Connectez-vous avec votre compte administrateur. Chaque connexion et modification d'inventaire est enregistrée dans le journal d'audit.
              </p>
            </div>

            {/* Error Message for Login */}
            {loginError && (
              <div className="w-full bg-red-50 border border-red-200 text-red-800 p-3.5 rounded-2xl text-xs flex items-center space-x-2 text-left animate-in fade-in">
                <AlertCircle className="w-4 h-4 shrink-0 text-red-600" />
                <span className="font-semibold leading-relaxed">{loginError}</span>
              </div>
            )}

            {/* 0. MANDATORY TOTP 2FA ENROLLMENT SCREEN */}
            {mfaSetupRequired ? (
              <form onSubmit={handleConfirmMandatoryMfa} className="w-full space-y-4 text-left animate-in fade-in">
                <div className="p-3.5 bg-emerald-50 border border-emerald-200 text-emerald-950 rounded-2xl text-xs space-y-1">
                  <span className="font-bold flex items-center space-x-1.5">
                    <Smartphone className="w-4 h-4 text-emerald-700" />
                    <span>Activation obligatoire de la double authentification (2FA)</span>
                  </span>
                  <p className="text-gray-600 leading-relaxed">
                    Pour protéger ce compte ({currentAdmin?.role}), ajoutez la clé ci-dessous dans votre application d'authentification (Google Authenticator, Authy, 1Password), conservez vos codes de secours, puis saisissez le code à 6 chiffres.
                  </p>
                </div>

                {mfaSetupLoading || !mfaSetupData ? (
                  <div className="p-4 bg-gray-50 border border-gray-200 rounded-xl text-xs text-center text-gray-600">
                    Génération de votre clé TOTP chiffrée en cours...
                  </div>
                ) : (
                  <>
                    <div className="p-3.5 bg-gray-50 border border-gray-200 rounded-xl space-y-2 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-gray-700">Clé secrète (Base32) :</span>
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard?.writeText(mfaSetupData.secret);
                          }}
                          className="inline-flex items-center space-x-1 text-[11px] font-semibold text-[#3f704d] hover:underline cursor-pointer"
                        >
                          <Copy className="w-3 h-3" />
                          <span>Copier</span>
                        </button>
                      </div>
                      <code className="block w-full bg-white border border-gray-200 rounded-lg px-3 py-2 font-mono text-xs font-bold text-gray-900 break-all select-all">
                        {mfaSetupData.secret}
                      </code>
                      <a
                        href={mfaSetupData.otpauthUrl}
                        className="inline-block text-[11px] font-semibold text-[#3f704d] hover:underline"
                      >
                        Ouvrir directement dans l'application d'authentification
                      </a>
                    </div>

                    <div className="p-3.5 bg-amber-50/70 border border-amber-200 rounded-xl space-y-2 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-bold text-amber-950">Codes de secours à usage unique (8 codes)</span>
                        <button
                          type="button"
                          onClick={() => {
                            void navigator.clipboard?.writeText(mfaSetupData.recoveryCodes.join('\n'));
                          }}
                          className="inline-flex items-center space-x-1 text-[11px] font-semibold text-amber-900 hover:underline cursor-pointer"
                        >
                          <Copy className="w-3 h-3" />
                          <span>Tout copier</span>
                        </button>
                      </div>
                      <div className="grid grid-cols-2 gap-1.5 font-mono text-[11px]">
                        {mfaSetupData.recoveryCodes.map((rc) => (
                          <div key={rc} className="bg-white border border-amber-200 rounded-lg px-2 py-1 text-center font-bold text-gray-900 select-all">
                            {rc}
                          </div>
                        ))}
                      </div>
                      <label className="flex items-start space-x-2 pt-1 cursor-pointer text-[11px] text-amber-950">
                        <input
                          type="checkbox"
                          checked={mfaSavedRecoveryConfirmed}
                          onChange={(e) => setMfaSavedRecoveryConfirmed(e.target.checked)}
                          className="mt-0.5 rounded accent-[#3f704d]"
                        />
                        <span>J'ai bien sauvegardé ces codes de secours en lieu sûr (affichés une seule fois).</span>
                      </label>
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-gray-700 mb-1">
                        Code à 6 chiffres affiché dans votre application *
                      </label>
                      <input
                        type="text"
                        required
                        maxLength={6}
                        placeholder="123456"
                        value={mfaSetupCode}
                        onChange={(e) => setMfaSetupCode(e.target.value.replace(/[^0-9]/g, ''))}
                        className="w-full px-3.5 py-3 text-center tracking-widest font-mono text-xl font-bold bg-gray-50 border border-gray-300 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#3f704d]"
                      />
                    </div>
                  </>
                )}

                <div className="pt-2 space-y-2">
                  <button
                    type="submit"
                    disabled={mfaSetupLoading || !mfaSetupData}
                    className="w-full bg-[#3f704d] hover:bg-[#335c3f] disabled:opacity-50 text-white py-3.5 px-6 rounded-xl text-sm font-extrabold tracking-wide transition flex items-center justify-center space-x-2.5 shadow-md cursor-pointer"
                  >
                    <CheckCircle2 className="w-4 h-4" />
                    <span>Activer la double authentification</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleLogout}
                    className="w-full bg-gray-100 hover:bg-gray-200 text-gray-700 py-2.5 px-4 rounded-xl text-xs font-medium transition cursor-pointer"
                  >
                    Annuler et se déconnecter
                  </button>
                </div>
              </form>
            ) : requireMfa ? (
              /* 1. MFA CHALLENGE SCREEN */
              <form onSubmit={handleMfaSubmit} className="w-full space-y-4 text-left animate-in fade-in">
                <div className="p-3.5 bg-emerald-50 border border-emerald-200 text-emerald-950 rounded-2xl text-xs space-y-1">
                  <span className="font-bold flex items-center space-x-1.5">
                    <ShieldCheck className="w-4 h-4 text-emerald-700" />
                    <span>Double Authentification Requise (2FA)</span>
                  </span>
                  <p className="text-gray-600 leading-relaxed">
                    Saisissez le code TOTP à 6 chiffres de votre application d'authentification, ou un code de secours à usage unique.
                  </p>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">
                    Code 2FA (6 chiffres) ou code de secours *
                  </label>
                  <input
                    type="text"
                    required
                    maxLength={12}
                    placeholder="123456 ou ABCD-EFGH"
                    value={mfaCode}
                    onChange={(e) => setMfaCode(e.target.value.toUpperCase().replace(/[^A-Z0-9-]/g, ''))}
                    className="w-full px-3.5 py-3 text-center tracking-widest font-mono text-xl font-bold bg-gray-50 border border-gray-300 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#3f704d]"
                  />
                </div>

                <div className="pt-2 space-y-2">
                  <button
                    type="submit"
                    className="w-full bg-[#3f704d] hover:bg-[#335c3f] text-white py-3.5 px-6 rounded-xl text-sm font-extrabold tracking-wide transition flex items-center justify-center space-x-2.5 shadow-md cursor-pointer"
                  >
                    <CheckCircle2 className="w-4 h-4" />
                    <span>Valider le code de sécurité</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setRequireMfa(false);
                      setMfaChallengeToken(null);
                      setMfaCode('');
                    }}
                    className="w-full bg-gray-100 hover:bg-gray-200 text-gray-700 py-2.5 px-4 rounded-xl text-xs font-medium transition cursor-pointer"
                  >
                    Annuler et retourner
                  </button>
                </div>
              </form>
            ) : needsSetup ? (
              /* 1B. FIRST-RUN SUPER ADMIN SETUP */
              <form onSubmit={handleBootstrapSubmit} className="w-full space-y-4 text-left animate-in fade-in">
                <div className="p-3.5 bg-emerald-50 border border-emerald-200 text-emerald-950 rounded-2xl text-xs space-y-1">
                  <span className="font-bold flex items-center space-x-1.5">
                    <KeyRound className="w-4 h-4 text-emerald-700" />
                    <span>Configuration initiale Super Admin</span>
                  </span>
                  <p className="text-gray-600 leading-relaxed">
                    Aucun compte administrateur n'est encore configuré. Définissez votre premier accès Super Admin pour sécuriser le portail.
                  </p>
                </div>

                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Nom complet</label>
                  <input
                    type="text"
                    placeholder="Direction Boutique"
                    value={setupName}
                    onChange={(e) => setSetupName(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-xs sm:text-sm bg-gray-50 border border-gray-300 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#3f704d]"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Identifiant ou E-mail *</label>
                  <input
                    type="text"
                    required
                    autoCapitalize="none"
                    autoCorrect="off"
                    placeholder="admin"
                    value={setupIdentifier}
                    onChange={(e) => setSetupIdentifier(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-xs sm:text-sm bg-gray-50 border border-gray-300 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#3f704d]"
                  />
                </div>

                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Mot de passe (min. 8 caractères) *</label>
                  <input
                    type="password"
                    required
                    minLength={8}
                    placeholder="Choisissez un mot de passe fort"
                    value={setupPassword}
                    onChange={(e) => setSetupPassword(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-xs sm:text-sm bg-gray-50 border border-gray-300 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#3f704d]"
                  />
                </div>

                <div className="pt-2 space-y-2">
                  <button
                    type="submit"
                    className="w-full bg-[#3f704d] hover:bg-[#335c3f] text-white py-3.5 px-6 rounded-xl text-sm font-extrabold tracking-wide transition flex items-center justify-center space-x-2.5 shadow-md cursor-pointer"
                  >
                    <ShieldCheck className="w-4 h-4 text-emerald-200" />
                    <span>Créer mon accès Super Admin</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleModalClose}
                    className="w-full bg-gray-100 hover:bg-gray-200 text-gray-700 py-2.5 px-4 rounded-xl text-xs font-medium transition cursor-pointer"
                  >
                    Retour au site public
                  </button>
                </div>
              </form>
            ) : isResettingPassword ? (
              /* 2. PASSWORD RESET FLOW */
              <div className="w-full space-y-4 text-left animate-in fade-in">
                <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-900">
                  <span className="font-bold">Réinitialisation Sécurisée</span>
                  <p className="text-gray-600 mt-0.5">
                    Générez un jeton de réinitialisation unique valide 1 heure pour changer votre mot de passe.
                  </p>
                </div>

                {resetStatusMsg && (
                  <div className="bg-emerald-100 border border-emerald-300 text-emerald-950 p-3 rounded-xl text-xs">
                    {resetStatusMsg}
                  </div>
                )}
                {resetErrorMsg && (
                  <div className="bg-red-50 border border-red-200 text-red-800 p-3 rounded-xl text-xs">
                    {resetErrorMsg}
                  </div>
                )}

                {!isResetTokenStep ? (
                  <form onSubmit={handleForgotPasswordRequest} className="space-y-3">
                    <div>
                      <label className="block text-xs font-semibold text-gray-700 mb-1">
                        Identifiant ou E-mail administrateur
                      </label>
                      <input
                        type="text"
                        required
                        placeholder="Identifiant ou adresse e-mail"
                        value={resetIdentifier}
                        onChange={(e) => setResetIdentifier(e.target.value)}
                        className="w-full px-3.5 py-2.5 text-xs sm:text-sm bg-gray-50 border border-gray-300 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#3f704d]"
                      />
                    </div>

                    <button
                      type="submit"
                      className="w-full bg-[#3f704d] hover:bg-[#335c3f] text-white py-2.5 px-4 rounded-xl text-xs font-bold transition flex items-center justify-center space-x-1.5 cursor-pointer shadow-xs"
                    >
                      <span>Générer un jeton de réinitialisation</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setIsResetTokenStep(true)}
                      className="w-full text-center text-xs text-[#3f704d] hover:underline pt-1 cursor-pointer"
                    >
                      J'ai déjà un jeton de réinitialisation
                    </button>
                  </form>
                ) : (
                  <form onSubmit={handlePasswordResetConfirm} className="space-y-3">
                    <div>
                      <label className="block text-xs font-semibold text-gray-700 mb-1">
                        Jeton de réinitialisation *
                      </label>
                      <input
                        type="text"
                        required
                        placeholder="Collez votre jeton unique"
                        value={resetTokenInput}
                        onChange={(e) => setResetTokenInput(e.target.value)}
                        className="w-full px-3.5 py-2 text-xs font-mono bg-gray-50 border border-gray-300 rounded-xl focus:bg-white focus:ring-2 focus:ring-[#3f704d]"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-gray-700 mb-1">
                        Nouveau mot de passe (min. 8 caractères) *
                      </label>
                      <input
                        type="password"
                        required
                        minLength={8}
                        placeholder="Nouveau mot de passe fort"
                        value={resetNewPassword}
                        onChange={(e) => setResetNewPassword(e.target.value)}
                        className="w-full px-3.5 py-2.5 text-xs sm:text-sm bg-gray-50 border border-gray-300 rounded-xl focus:bg-white focus:ring-2 focus:ring-[#3f704d]"
                      />
                    </div>

                    <button
                      type="submit"
                      className="w-full bg-[#3f704d] hover:bg-[#335c3f] text-white py-2.5 px-4 rounded-xl text-xs font-bold transition flex items-center justify-center space-x-1.5 cursor-pointer shadow-xs"
                    >
                      <span>Mettre à jour mon mot de passe</span>
                    </button>
                  </form>
                )}

                <button
                  type="button"
                  onClick={() => {
                    setIsResettingPassword(false);
                    setIsResetTokenStep(false);
                    setResetStatusMsg(null);
                    setResetErrorMsg(null);
                  }}
                  className="w-full bg-gray-100 hover:bg-gray-200 text-gray-700 py-2 px-3 rounded-xl text-xs transition cursor-pointer text-center"
                >
                  Retour à la connexion
                </button>
              </div>
            ) : (
              /* 3. STANDARD LOGIN FORM */
              <form onSubmit={handleLoginSubmit} className="w-full space-y-4 text-left animate-in fade-in">
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block text-xs font-semibold text-gray-700">
                      Identifiant ou E-mail administrateur
                    </label>
                  </div>
                  <input
                    type="text"
                    required
                    autoCapitalize="none"
                    autoCorrect="off"
                    placeholder="Identifiant ou adresse e-mail"
                    value={loginUser}
                    onChange={(e) => setLoginUser(e.target.value)}
                    className="w-full px-3.5 py-2.5 text-xs sm:text-sm bg-gray-50 border border-gray-300 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#3f704d]"
                  />
                </div>

                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block text-xs font-semibold text-gray-700">
                      Mot de passe administrateur
                    </label>
                    <button
                      type="button"
                      onClick={() => setIsResettingPassword(true)}
                      className="text-[11px] text-[#3f704d] hover:underline cursor-pointer"
                    >
                      Mot de passe oublié ?
                    </button>
                  </div>
                  <div className="relative">
                    <input
                      type={showPassword ? 'text' : 'password'}
                      required
                      placeholder="Saisissez votre mot de passe"
                      value={loginPassword}
                      onChange={(e) => setLoginPassword(e.target.value)}
                      className="w-full pl-3.5 pr-10 py-2.5 text-xs sm:text-sm bg-gray-50 border border-gray-300 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#3f704d]"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="absolute right-3 top-2.5 text-gray-400 hover:text-gray-700 focus:outline-none cursor-pointer"
                      title={showPassword ? 'Masquer le mot de passe' : 'Afficher le mot de passe'}
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                {/* Action buttons */}
                <div className="pt-2 space-y-2">
                  <button
                    type="submit"
                    className="w-full bg-[#3f704d] hover:bg-[#335c3f] active:bg-[#2d4f36] text-white py-3.5 px-6 rounded-xl text-sm font-extrabold tracking-wide transition flex items-center justify-center space-x-2.5 shadow-md hover:shadow-lg cursor-pointer active:scale-98 border border-emerald-600/30"
                  >
                    <LogIn className="w-4 h-4 text-emerald-200" />
                    <span>Se connecter / Log in</span>
                  </button>

                  <button
                    type="button"
                    onClick={handleModalClose}
                    className="w-full bg-gray-100 hover:bg-gray-200 text-gray-700 py-2.5 px-4 rounded-xl text-xs font-medium transition cursor-pointer"
                  >
                    Retour au site public
                  </button>
                </div>
              </form>
            )}
          </div>
        ) : (
          /* ============================================================ */
          /* VIEW 2: AUTHENTICATED MULTI-ADMIN WORKSPACE & AUDIT TRAIL */
          /* ============================================================ */
          <>
            {/* Top Bar with Active Admin Info & Navigation */}
            <div className="bg-emerald-950 text-white p-4 sm:p-5 flex flex-wrap items-center justify-between gap-3 shrink-0">
              
              {/* Brand and Active Admin details */}
              <div className="flex items-center space-x-3">
                <div
                  className="w-10 h-10 rounded-xl text-white flex items-center justify-center font-extrabold text-sm shadow-xs shrink-0"
                  style={{ backgroundColor: currentAdmin?.avatarColor || '#3f704d' }}
                >
                  {currentInitials}
                </div>
                <div>
                  <div className="flex items-center space-x-2 flex-wrap">
                    <span className="text-xs font-bold text-white">
                      {currentAdmin?.name || 'Administrator'}
                    </span>
                    <span className="text-[10px] text-emerald-300 font-mono">
                      @{currentAdmin?.username}
                    </span>
                    <span className="bg-emerald-800 text-emerald-200 px-2 py-0.5 rounded-full text-[10px] font-bold">
                      {currentAdmin?.role || 'Admin'}
                    </span>
                  </div>
                  <p className="text-[11px] text-emerald-300/80">
                    Portail de gestion • 3 Communes Informatique
                  </p>
                </div>
              </div>

              {/* Top Controls: Switch Admin / Logout & Close */}
              <div className="flex items-center space-x-2">
                <button
                  onClick={handleLogout}
                  title="Changer d'utilisateur ou se déconnecter"
                  className="bg-red-900/80 hover:bg-red-800 text-red-200 px-3 py-1.5 rounded-xl text-xs font-medium border border-red-700 transition flex items-center space-x-1.5 cursor-pointer"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  <span>Changer d'admin / Se déconnecter</span>
                </button>

                <button
                  onClick={handleModalClose}
                  className="text-emerald-300 hover:text-white p-1 rounded-lg transition cursor-pointer"
                  title="Fermer"
                >
                  <X className="w-6 h-6" />
                </button>
              </div>
            </div>

            {/* Sub-navigation Tabs */}
            <div className="bg-emerald-900/90 border-b border-emerald-800 px-3 sm:px-6 flex items-center space-x-1 sm:space-x-2 overflow-x-auto text-xs shrink-0 scrollbar-thin">
              <button
                onClick={() => setActiveBackendTab('requests')}
                className={`py-3 px-2.5 font-bold border-b-2 transition flex items-center space-x-1.5 whitespace-nowrap cursor-pointer ${
                  activeBackendTab === 'requests'
                    ? 'border-emerald-400 text-white'
                    : 'border-transparent text-emerald-200/70 hover:text-white'
                }`}
              >
                <Inbox className="w-4 h-4" />
                <span>Commandes & Demandes</span>
                {customerRequests.filter(r => r.status === 'new').length > 0 ? (
                  <span className="bg-red-500 text-white font-extrabold px-1.5 py-0.2 rounded-full text-[10px] animate-pulse">
                    {customerRequests.filter(r => r.status === 'new').length}
                  </span>
                ) : (
                  <span className="bg-emerald-800 text-emerald-200 px-1.5 py-0.2 rounded-full text-[10px]">
                    {customerRequests.length}
                  </span>
                )}
              </button>

              <button
                onClick={() => setActiveBackendTab('products')}
                className={`py-3 px-2.5 font-bold border-b-2 transition flex items-center space-x-1.5 whitespace-nowrap cursor-pointer ${
                  activeBackendTab === 'products'
                    ? 'border-emerald-400 text-white'
                    : 'border-transparent text-emerald-200/70 hover:text-white'
                }`}
              >
                <Package className="w-4 h-4" />
                <span>Produits & Stock</span>
                <span className="bg-emerald-800 text-emerald-200 px-1.5 py-0.2 rounded-full text-[10px]">
                  {products.length}
                </span>
              </button>

              <button
                onClick={() => setActiveBackendTab('repairs')}
                className={`py-3 px-2.5 font-bold border-b-2 transition flex items-center space-x-1.5 whitespace-nowrap cursor-pointer ${
                  activeBackendTab === 'repairs'
                    ? 'border-emerald-400 text-white'
                    : 'border-transparent text-emerald-200/70 hover:text-white'
                }`}
              >
                <Wrench className="w-4 h-4" />
                <span>Réparations SAV</span>
                <span className="bg-emerald-800 text-emerald-200 px-1.5 py-0.2 rounded-full text-[10px]">
                  {repairTariffs.length}
                </span>
              </button>

              <button
                onClick={() => setActiveBackendTab('print')}
                className={`py-3 px-2.5 font-bold border-b-2 transition flex items-center space-x-1.5 whitespace-nowrap cursor-pointer ${
                  activeBackendTab === 'print'
                    ? 'border-emerald-400 text-white'
                    : 'border-transparent text-emerald-200/70 hover:text-white'
                }`}
              >
                <Printer className="w-4 h-4" />
                <span>Tarifs Imprimerie</span>
              </button>

              <button
                onClick={() => setActiveBackendTab('money')}
                className={`py-3 px-2.5 font-bold border-b-2 transition flex items-center space-x-1.5 whitespace-nowrap cursor-pointer ${
                  activeBackendTab === 'money'
                    ? 'border-emerald-400 text-white'
                    : 'border-transparent text-emerald-200/70 hover:text-white'
                }`}
              >
                <Send className="w-4 h-4" />
                <span>Transfert d'argent</span>
                <span className="bg-emerald-800 text-emerald-200 px-1.5 py-0.2 rounded-full text-[10px]">
                  {moneyPartners.length}
                </span>
              </button>

              <button
                onClick={() => setActiveBackendTab('slider')}
                className={`py-3 px-2.5 font-bold border-b-2 transition flex items-center space-x-1.5 whitespace-nowrap cursor-pointer ${
                  activeBackendTab === 'slider'
                    ? 'border-emerald-400 text-white'
                    : 'border-transparent text-emerald-200/70 hover:text-white'
                }`}
              >
                <SlidersHorizontal className="w-4 h-4" />
                <span>Slider Posters</span>
                <span className="bg-emerald-800 text-emerald-200 px-1.5 py-0.2 rounded-full text-[10px]">
                  {sliderItems.length}
                </span>
              </button>

              <button
                onClick={() => setActiveBackendTab('settings')}
                className={`py-3 px-2.5 font-bold border-b-2 transition flex items-center space-x-1.5 whitespace-nowrap cursor-pointer ${
                  activeBackendTab === 'settings'
                    ? 'border-emerald-400 text-white'
                    : 'border-transparent text-emerald-200/70 hover:text-white'
                }`}
              >
                <Settings className="w-4 h-4" />
                <span>Boutique & Infos</span>
              </button>

              <button
                onClick={() => setActiveBackendTab('categories')}
                className={`py-3 px-2.5 font-bold border-b-2 transition flex items-center space-x-1.5 whitespace-nowrap cursor-pointer ${
                  activeBackendTab === 'categories'
                    ? 'border-emerald-400 text-white'
                    : 'border-transparent text-emerald-200/70 hover:text-white'
                }`}
              >
                <Tag className="w-4 h-4" />
                <span>Catégories</span>
                <span className="bg-emerald-800 text-emerald-200 px-1.5 py-0.2 rounded-full text-[10px]">
                  {categories.length}
                </span>
              </button>

              {(currentAdmin?.role === 'Super Admin' || currentAdmin?.role === 'Store Manager') && (
                <>
                  <button
                    onClick={() => setActiveBackendTab('audit')}
                    className={`py-3 px-2.5 font-bold border-b-2 transition flex items-center space-x-1.5 whitespace-nowrap cursor-pointer ${
                      activeBackendTab === 'audit'
                        ? 'border-emerald-400 text-white'
                        : 'border-transparent text-emerald-200/70 hover:text-white'
                    }`}
                  >
                    <History className="w-4 h-4" />
                    <span>Journal d'audit</span>
                    <span className="bg-emerald-800 text-emerald-200 px-1.5 py-0.2 rounded-full text-[10px]">
                      {auditLogs.length}
                    </span>
                  </button>

                  <button
                    onClick={() => setActiveBackendTab('admins')}
                    className={`py-3 px-2.5 font-bold border-b-2 transition flex items-center space-x-1.5 whitespace-nowrap cursor-pointer ${
                      activeBackendTab === 'admins'
                        ? 'border-emerald-400 text-white'
                        : 'border-transparent text-emerald-200/70 hover:text-white'
                    }`}
                  >
                    <Users className="w-4 h-4" />
                    <span>Comptes</span>
                    <span className="bg-emerald-800 text-emerald-200 px-1.5 py-0.2 rounded-full text-[10px]">
                      {admins.length}
                    </span>
                  </button>
                </>
              )}

              {currentAdmin?.role === 'Super Admin' && (
                <button
                  onClick={() => setActiveBackendTab('security')}
                  className={`py-3 px-2.5 font-bold border-b-2 transition flex items-center space-x-1.5 whitespace-nowrap cursor-pointer ${
                    activeBackendTab === 'security'
                      ? 'border-emerald-400 text-white'
                      : 'border-transparent text-emerald-200/70 hover:text-white'
                  }`}
                >
                  <ShieldAlert className="w-4 h-4 text-emerald-300" />
                  <span>Sécurité & Sauvegardes</span>
                </button>
              )}
            </div>

            {/* Feedback Alert */}
            {feedback && (
              <div className="bg-emerald-600 text-white px-4 py-2 text-xs font-semibold flex items-center space-x-2 shrink-0 animate-in fade-in">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>{feedback}</span>
              </div>
            )}

            {/* Main Content Area based on Active Tab */}
            <div className="p-4 sm:p-6 overflow-y-auto flex-1 space-y-6">

              {/* ============================================================ */}
              {/* TAB: CUSTOMER ORDERS & REQUESTS INBOX */}
              {/* ============================================================ */}
              {activeBackendTab === 'requests' && (
                <AdminRequestsView
                  requests={customerRequests}
                  onUpdateRequestStatus={onUpdateCustomerRequestStatus}
                  onDeleteRequest={onDeleteCustomerRequest}
                />
              )}

              {/* ============================================================ */}
              {/* TAB: REPAIRS & SAV ATELIER */}
              {/* ============================================================ */}
              {activeBackendTab === 'repairs' && (
                <AdminRepairsView
                  repairTariffs={repairTariffs}
                  onUpdateTariffs={onUpdateRepairTariffs}
                  onResetTariffs={onResetRepairTariffs || (() => {})}
                  adminRole={currentAdmin?.role || 'Super Admin'}
                  showFeedback={showFeedback}
                  logAuditAction={(action, summary, details) => logAudit(action as AuditActionType, summary, details)}
                />
              )}

              {/* ============================================================ */}
              {/* TAB: PRINT, PHOTOCOPY & DOCUMENT TARIFFS */}
              {/* ============================================================ */}
              {activeBackendTab === 'print' && (
                <AdminPrintPricingView
                  pricing={printPricing}
                  onUpdatePricing={onUpdatePrintPricing}
                  onResetPricing={onResetPrintPricing || (() => {})}
                  adminRole={currentAdmin?.role || 'Super Admin'}
                  showFeedback={showFeedback}
                  logAuditAction={(action, summary, details) => logAudit(action as AuditActionType, summary, details)}
                />
              )}

              {/* ============================================================ */}
              {/* TAB: MONEY TRANSFER & MOBILE RECHARGES */}
              {/* ============================================================ */}
              {activeBackendTab === 'money' && (
                <AdminMoneyTransferView
                  partners={moneyPartners}
                  onUpdatePartners={onUpdateMoneyPartners}
                  onResetPartners={onResetMoneyPartners || (() => {})}
                  adminRole={currentAdmin?.role || 'Super Admin'}
                  showFeedback={showFeedback}
                  logAuditAction={(action, summary, details) => logAudit(action as AuditActionType, summary, details)}
                />
              )}

              {/* ============================================================ */}
              {/* TAB: SLIDER POSTERS & HERO CAROUSEL */}
              {/* ============================================================ */}
              {activeBackendTab === 'slider' && (
                <AdminSliderView
                  slides={sliderItems}
                  onUpdateSlides={onUpdateSliderItems}
                  onResetSlides={onResetSliderItems || (() => {})}
                  adminRole={currentAdmin?.role || 'Super Admin'}
                  showFeedback={showFeedback}
                  logAuditAction={(action, summary, details) => logAudit(action as AuditActionType, summary, details)}
                />
              )}

              {/* ============================================================ */}
              {/* TAB: STORE SETTINGS & GENERAL COORDINATES */}
              {/* ============================================================ */}
              {activeBackendTab === 'settings' && (
                <AdminStoreSettingsView
                  settings={storeSettings}
                  onUpdateSettings={onUpdateStoreSettings}
                  onResetSettings={onResetStoreSettings || (() => {})}
                  adminRole={currentAdmin?.role || 'Super Admin'}
                  showFeedback={showFeedback}
                  logAuditAction={(action, summary, details) => logAudit(action as AuditActionType, summary, details)}
                />
              )}

              {/* ============================================================ */}
              {/* TAB: AUDIT TRAIL & ACTIVITY LOG */}
              {/* ============================================================ */}
              {activeBackendTab === 'audit' && (currentAdmin?.role === 'Super Admin' || currentAdmin?.role === 'Store Manager') && (
                <AuditTrailView
                  logs={auditLogs}
                  admins={admins}
                  onClearLogs={() => {
                    setAuditLogs([]);
                    showFeedback('Affichage du journal effacé.');
                  }}
                />
              )}

              {/* ============================================================ */}
              {/* TAB 3: ADMIN ACCOUNTS & PERMISSIONS */}
              {/* ============================================================ */}
              {activeBackendTab === 'admins' && (currentAdmin?.role === 'Super Admin' || currentAdmin?.role === 'Store Manager') && (
                <AdminAccountsView
                  admins={admins}
                  currentAdmin={currentAdmin}
                  auditLogs={auditLogs}
                  onAddAdmin={handleAddAdminAccount}
                  onDeleteAdmin={handleDeleteAdminAccount}
                />
              )}

              {/* ============================================================ */}
              {/* TAB 4: CATEGORY CONFIGURATION */}
              {/* ============================================================ */}
              {activeBackendTab === 'categories' && (
                <div className="space-y-5 animate-in fade-in duration-200">
                  <div className="bg-emerald-50/80 border border-emerald-200 rounded-2xl p-4 sm:p-5 space-y-4">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div>
                        <h3 className="font-extrabold text-base text-emerald-950 flex items-center space-x-2">
                          <Tag className="w-4 h-4 text-emerald-800" />
                          <span>Rayons & Catégories ({categories.length})</span>
                        </h3>
                        <p className="text-xs text-emerald-700 mt-0.5">
                          Créez et gérez les rayons de classement de votre inventaire.
                        </p>
                      </div>
                    </div>

                    {categoryError && (
                      <div className="bg-red-50 text-red-700 border border-red-200 px-3 py-1.5 rounded-xl text-xs">
                        {categoryError}
                      </div>
                    )}

                    <form onSubmit={handleAddCategorySubmit} className="flex flex-col sm:flex-row gap-2">
                      <input
                        type="text"
                        placeholder="ex. Montres connectées, Accessoires gaming, Périphériques..."
                        value={newCategoryName}
                        onChange={(e) => setNewCategoryName(e.target.value)}
                        className="flex-1 px-3.5 py-2 text-xs bg-white border border-gray-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-[#3f704d]"
                      />
                      <button
                        type="submit"
                        className="bg-[#3f704d] hover:bg-[#335c3f] text-white px-4 py-2 rounded-xl text-xs font-bold transition flex items-center justify-center space-x-1.5 shadow-xs cursor-pointer"
                      >
                        <FolderPlus className="w-4 h-4" />
                        <span>Ajouter un rayon</span>
                      </button>
                    </form>

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2">
                      {categories.map((cat) => {
                        const count = products.filter((p) => p.category === cat).length;
                        return (
                          <div
                            key={cat}
                            className="bg-white border border-emerald-200 p-3 rounded-xl flex items-center justify-between shadow-2xs"
                          >
                            <div>
                              <p className="font-bold text-gray-900 text-xs">{cat}</p>
                              <p className="text-[10px] text-gray-500">{count} produit{count > 1 ? 's' : ''}</p>
                            </div>
                            {onDeleteCategory && (
                              <button
                                type="button"
                                onClick={() => {
                                  if (window.confirm(`Supprimer la catégorie "${cat}" ? Les articles resteront dans l'inventaire.`)) {
                                    handleDeleteCategoryWithLog(cat);
                                  }
                                }}
                                title={`Supprimer ${cat}`}
                                className="text-gray-400 hover:text-red-600 p-1 rounded-md transition cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}

              {/* ============================================================ */}
              {/* TAB 5: SECURITY MONITORING, ALERTS & BACKUPS */}
              {/* ============================================================ */}
              {activeBackendTab === 'security' && (
                <AdminSecurityView
                  adminRole={currentAdmin?.role || 'Super Admin'}
                  currentAdmin={currentAdmin}
                  onAdminUpdated={(updated) => {
                    setCurrentAdmin(updated);
                    onCurrentUserChange(updated);
                    setAdmins((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
                  }}
                  showFeedback={showFeedback}
                  logAuditAction={(action, summary, details) => logAudit(action as AuditActionType, summary, details)}
                />
              )}

              {/* ============================================================ */}
              {/* TAB 1: PRODUCTS & INVENTORY MANAGEMENT */}
              {/* ============================================================ */}
              {activeBackendTab === 'products' && (
                <div className="space-y-6 animate-in fade-in duration-200">
                  
                  {/* Action Bar */}
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white p-4 rounded-2xl border border-gray-200 shadow-2xs">
                    <div className="flex items-center space-x-2">
                      <button
                        onClick={handleStartAdd}
                        className="bg-[#3f704d] hover:bg-[#335c3f] text-white px-4 py-2 rounded-xl text-xs font-bold transition flex items-center space-x-1.5 shadow-xs cursor-pointer"
                      >
                        <Plus className="w-4 h-4" />
                        <span>+ Ajouter un produit</span>
                      </button>

                      <button
                        onClick={handleResetCatalogWithLog}
                        title="Réinitialiser le catalogue avec les articles par défaut"
                        className="bg-gray-100 hover:bg-gray-200 text-gray-700 px-3 py-2 rounded-xl text-xs font-medium transition flex items-center space-x-1.5 cursor-pointer"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span className="hidden sm:inline">Réinitialiser</span>
                      </button>
                    </div>

                    {/* Filter and Search */}
                    <div className="flex items-center space-x-2 flex-wrap">
                      <div className="relative">
                        <Search className="w-3.5 h-3.5 absolute left-3 top-2.5 text-gray-400" />
                        <input
                          type="text"
                          placeholder="Rechercher un article..."
                          value={searchTerm}
                          onChange={(e) => setSearchTerm(e.target.value)}
                          className="pl-8 pr-3 py-1.5 text-xs bg-gray-50 border border-gray-200 rounded-xl focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#3f704d]"
                        />
                      </div>

                      <select
                        value={selectedCategory}
                        onChange={(e) => setSelectedCategory(e.target.value)}
                        className="px-2.5 py-1.5 text-xs bg-gray-50 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-[#3f704d] text-gray-700 font-medium cursor-pointer"
                      >
                        <option value="All">Tous les rayons ({products.length})</option>
                        {categories.map((cat) => (
                          <option key={cat} value={cat}>
                            {cat}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  {/* Add / Edit Form Drawer */}
                  {(isAddingNew || editingProduct) && (
                    <div className="bg-emerald-50/70 border border-emerald-200 rounded-2xl p-4 sm:p-5 space-y-4 animate-in slide-in-from-top-2">
                      <div className="flex items-center justify-between border-b border-emerald-200 pb-3">
                        <h4 className="text-sm font-bold text-emerald-950 flex items-center space-x-2">
                          <Edit3 className="w-4 h-4 text-emerald-800" />
                          <span>{isAddingNew ? 'Ajouter un nouvel article au catalogue' : `Modifier : ${editingProduct?.name}`}</span>
                        </h4>
                        <button
                          onClick={() => {
                            setIsAddingNew(false);
                            setEditingProduct(null);
                          }}
                          className="text-gray-500 hover:text-gray-800 text-xs font-medium cursor-pointer"
                        >
                          Annuler
                        </button>
                      </div>

                      <form onSubmit={handleSaveProduct} className="space-y-4 text-xs">
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                          <div className="sm:col-span-2">
                            <label className="block font-semibold text-gray-700 mb-1">Nom / Référence du produit *</label>
                            <input
                              type="text"
                              required
                              value={formName}
                              onChange={(e) => setFormName(e.target.value)}
                              placeholder="ex. Apple iPhone 15 / 128 Go"
                              className="w-full px-3 py-2 bg-white border border-gray-300 rounded-xl focus:ring-2 focus:ring-[#3f704d]"
                            />
                          </div>

                          <div>
                            <div className="flex items-center justify-between mb-1">
                              <label className="block font-semibold text-gray-700">Rayon / Catégorie *</label>
                              <button
                                type="button"
                                onClick={() => setIsQuickAddingCat(!isQuickAddingCat)}
                                className="text-[10px] text-[#3f704d] hover:underline font-bold"
                              >
                                {isQuickAddingCat ? 'Choisir' : '+ Nouveau rayon'}
                              </button>
                            </div>

                            {isQuickAddingCat ? (
                              <div className="flex space-x-1">
                                <input
                                  type="text"
                                  placeholder="Nouveau rayon..."
                                  value={quickCatInput}
                                  onChange={(e) => setQuickCatInput(e.target.value)}
                                  className="w-full px-2 py-1.5 bg-white border border-gray-300 rounded-lg text-xs"
                                />
                                <button
                                  type="button"
                                  onClick={handleQuickAddCategory}
                                  className="bg-[#3f704d] text-white px-2 py-1 rounded-lg text-[10px] font-bold"
                                >
                                  OK
                                </button>
                              </div>
                            ) : (
                              <select
                                value={formCategory}
                                onChange={(e) => setFormCategory(e.target.value)}
                                className="w-full px-3 py-2 bg-white border border-gray-300 rounded-xl focus:ring-2 focus:ring-[#3f704d] cursor-pointer"
                              >
                                {categories.map((c) => (
                                  <option key={c} value={c}>
                                    {c}
                                  </option>
                                ))}
                              </select>
                            )}
                          </div>

                          <div>
                            <label className="block font-semibold text-gray-700 mb-1">Marque *</label>
                            <input
                              type="text"
                              required
                              value={formBrand}
                              onChange={(e) => setFormBrand(e.target.value)}
                              placeholder="Apple, Samsung, JBL..."
                              className="w-full px-3 py-2 bg-white border border-gray-300 rounded-xl focus:ring-2 focus:ring-[#3f704d]"
                            />
                          </div>

                          <div>
                            <label className="block font-semibold text-gray-700 mb-1">Prix de vente (€ TTC) *</label>
                            <input
                              type="number"
                              step="0.01"
                              required
                              min="0"
                              value={formPrice}
                              onChange={(e) => setFormPrice(Number(e.target.value))}
                              className="w-full px-3 py-2 bg-white border border-gray-300 rounded-xl focus:ring-2 focus:ring-[#3f704d]"
                            />
                          </div>

                          <div>
                            <label className="block font-semibold text-gray-700 mb-1">Prix d'origine (€ barré, facultatif)</label>
                            <input
                              type="number"
                              step="0.01"
                              min="0"
                              value={formOriginalPrice}
                              onChange={(e) => setFormOriginalPrice(Number(e.target.value))}
                              className="w-full px-3 py-2 bg-white border border-gray-300 rounded-xl focus:ring-2 focus:ring-[#3f704d]"
                            />
                          </div>

                          <div>
                            <label className="block font-semibold text-gray-700 mb-1">Quantité en stock *</label>
                            <input
                              type="number"
                              required
                              min="0"
                              value={formStock}
                              onChange={(e) => setFormStock(Number(e.target.value))}
                              className="w-full px-3 py-2 bg-white border border-gray-300 rounded-xl focus:ring-2 focus:ring-[#3f704d]"
                            />
                          </div>

                          <div>
                            <label className="block font-semibold text-gray-700 mb-1">Garantie</label>
                            <input
                              type="text"
                              value={formWarranty}
                              onChange={(e) => setFormWarranty(e.target.value)}
                              placeholder="Garantie magasin 12 mois"
                              className="w-full px-3 py-2 bg-white border border-gray-300 rounded-xl focus:ring-2 focus:ring-[#3f704d]"
                            />
                          </div>

                          <div>
                            <label className="block font-semibold text-gray-700 mb-1">URL de l'image principale</label>
                            <input
                              type="url"
                              value={formImage}
                              onChange={(e) => setFormImage(e.target.value)}
                              placeholder="https://..."
                              className="w-full px-3 py-2 bg-white border border-gray-300 rounded-xl focus:ring-2 focus:ring-[#3f704d]"
                            />
                          </div>

                          <div>
                            <label className="block font-semibold text-gray-700 mb-1">État du produit</label>
                            <input
                              type="text"
                              value={formCondition}
                              onChange={(e) => setFormCondition(e.target.value)}
                              placeholder="ex. Neuf sous blister ou Reconditionné certifié (Grade A+)"
                              className="w-full px-3 py-2 bg-white border border-gray-300 rounded-xl focus:ring-2 focus:ring-[#3f704d]"
                            />
                          </div>
                        </div>

                        <div>
                          <label className="block font-semibold text-gray-700 mb-1">
                            Galerie multi-photos (Une URL par ligne ou séparée par une virgule)
                          </label>
                          <textarea
                            rows={2}
                            value={formGalleryImages}
                            onChange={(e) => setFormGalleryImages(e.target.value)}
                            placeholder="https://images.unsplash.com/...&#10;https://images.unsplash.com/..."
                            className="w-full px-3 py-2 bg-white border border-gray-300 rounded-xl focus:ring-2 focus:ring-[#3f704d] font-mono text-[11px]"
                          />
                          <span className="text-[10px] text-gray-400">
                            Ajoutez plusieurs vues de face, dos, écran, connectique. La première photo sert de visuel principal.
                          </span>
                        </div>

                        <div>
                          <label className="block font-semibold text-gray-700 mb-1">Résumé court</label>
                          <input
                            type="text"
                            value={formDescription}
                            onChange={(e) => setFormDescription(e.target.value)}
                            placeholder="Courte présentation de 1 à 2 phrases affichée sur la carte du catalogue..."
                            className="w-full px-3 py-2 bg-white border border-gray-300 rounded-xl focus:ring-2 focus:ring-[#3f704d]"
                          />
                        </div>

                        <div>
                          <label className="block font-semibold text-gray-700 mb-1">Description complète & détaillée</label>
                          <textarea
                            rows={3}
                            value={formLongDescription}
                            onChange={(e) => setFormLongDescription(e.target.value)}
                            placeholder="Présentation exhaustive du modèle, des fonctionnalités, des performances, de l'état technique et des modalités de retrait..."
                            className="w-full px-3 py-2 bg-white border border-gray-300 rounded-xl focus:ring-2 focus:ring-[#3f704d]"
                          />
                        </div>

                        <div>
                          <label className="block font-semibold text-gray-700 mb-1">Caractéristiques techniques (séparées par une virgule)</label>
                          <input
                            type="text"
                            value={formSpecs}
                            onChange={(e) => setFormSpecs(e.target.value)}
                            placeholder="ex. Écran OLED, Charge rapide 20W, Stockage 128 Go, Connectivité 5G"
                            className="w-full px-3 py-2 bg-white border border-gray-300 rounded-xl focus:ring-2 focus:ring-[#3f704d]"
                          />
                        </div>

                        <div className="flex items-center space-x-2">
                          <input
                            type="checkbox"
                            id="featuredCheck"
                            checked={formFeatured}
                            onChange={(e) => setFormFeatured(e.target.checked)}
                            className="rounded text-[#3f704d] focus:ring-[#3f704d] accent-[#3f704d]"
                          />
                          <label htmlFor="featuredCheck" className="text-gray-700 font-medium cursor-pointer">
                            Mettre ce produit en avant dans la vitrine
                          </label>
                        </div>

                        <div className="flex items-center justify-end space-x-2 pt-2">
                          <button
                            type="button"
                            onClick={() => {
                              setIsAddingNew(false);
                              setEditingProduct(null);
                            }}
                            className="bg-white border border-gray-300 text-gray-700 px-4 py-2 rounded-xl text-xs font-semibold cursor-pointer"
                          >
                            Annuler
                          </button>
                          <button
                            type="submit"
                            className="bg-[#3f704d] hover:bg-[#335c3f] text-white px-5 py-2 rounded-xl text-xs font-bold shadow-xs cursor-pointer flex items-center space-x-1.5"
                          >
                            <Save className="w-3.5 h-3.5" />
                            <span>{isAddingNew ? 'Enregistrer le produit' : 'Enregistrer les modifications'}</span>
                          </button>
                        </div>
                      </form>
                    </div>
                  )}

                  {/* Products Table */}
                  <div className="bg-white border border-gray-200 rounded-2xl overflow-hidden shadow-xs">
                    <div className="overflow-x-auto">
                      <table className="w-full text-left text-xs">
                        <thead className="bg-gray-50 text-gray-600 font-semibold border-b border-gray-200">
                          <tr>
                            <th className="p-3">Produit</th>
                            <th className="p-3">Rayon</th>
                            <th className="p-3">Marque</th>
                            <th className="p-3">Prix (€)</th>
                            <th className="p-3">Stock</th>
                            <th className="p-3">Garantie</th>
                            <th className="p-3 text-right">Actions</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-100">
                          {filteredProducts.map((p) => (
                            <tr key={p.id} className="hover:bg-emerald-50/40 transition">
                              <td className="p-3 flex items-center space-x-2.5">
                                <img
                                  src={p.image}
                                  alt={p.name}
                                  className="w-9 h-9 rounded-lg object-cover border border-gray-200 shrink-0"
                                  onError={(e) => {
                                    (e.target as HTMLImageElement).src =
                                      'https://images.unsplash.com/photo-1511707171634-5f897ff02aa9?auto=format&fit=crop&w=400&q=80';
                                  }}
                                />
                                <div>
                                  <p className="font-bold text-gray-900 leading-tight">{p.name}</p>
                                  {p.featured && (
                                    <span className="text-[9px] bg-amber-100 text-amber-800 px-1.5 py-0.2 rounded font-semibold">
                                      En vedette
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td className="p-3 text-gray-600">{p.category}</td>
                              <td className="p-3 font-medium text-gray-800">{p.brand}</td>
                              <td className="p-3 font-bold text-emerald-950">{p.price.toFixed(2).replace('.', ',')} €</td>
                              <td className="p-3">
                                <span
                                  className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                    p.stock > 0
                                      ? 'bg-emerald-100 text-emerald-800'
                                      : 'bg-red-100 text-red-800'
                                  }`}
                                >
                                  {p.stock > 0 ? `${p.stock} en stock` : 'Rupture'}
                                </span>
                              </td>
                              <td className="p-3 text-gray-500 text-[11px]">{p.warranty}</td>
                              <td className="p-3 text-right">
                                <div className="inline-flex items-center space-x-1">
                                  <button
                                    onClick={() => handleStartEdit(p)}
                                    title="Modifier le produit"
                                    className="p-1.5 text-gray-600 hover:text-emerald-700 hover:bg-emerald-50 rounded-lg transition cursor-pointer"
                                  >
                                    <Edit3 className="w-4 h-4" />
                                  </button>
                                  <button
                                    onClick={() => handleDeleteProductWithLog(p)}
                                    title="Supprimer le produit"
                                    className="p-1.5 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition cursor-pointer"
                                  >
                                    <Trash2 className="w-4 h-4" />
                                  </button>
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>

                </div>
              )}

            </div>
          </>
        )}

      </div>
    </div>
  );
};
