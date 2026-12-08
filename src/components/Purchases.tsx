import React, { useState, useEffect } from 'react';
import { db, handleFirestoreError, OperationType, formatFirebaseTimestamp } from '../lib/firebase';
import { collection, query, onSnapshot, addDoc, updateDoc, doc, serverTimestamp, runTransaction, deleteDoc, increment, getDocs, where, Timestamp } from 'firebase/firestore';
import { Purchase, PurchaseItem, Vendor, Material } from '../types';
import { Plus, X, ShoppingCart, Save, Trash2, CheckCircle, Pencil } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { useAuth } from '../contexts/AuthContext';

export default function Purchases() {
  const { user: currentUser } = useAuth();
  const [purchases, setPurchases] = useState<Purchase[]>([]);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [materials, setMaterials] = useState<Material[]>([]);
  const [showAddForm, setShowAddForm] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [receivingId, setReceivingId] = useState<string | null>(null);
  const [editingPurchase, setEditingPurchase] = useState<Purchase | null>(null);
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');

  const [formData, setFormData] = useState({
    vendorId: '',
    items: [] as PurchaseItem[],
    note: '',
    receivedDate: ''
  });

  useEffect(() => {
    const qPurchases = query(collection(db, 'purchases'));
    const unsubscribePurchases = onSnapshot(qPurchases, (snapshot) => {
      const data: Purchase[] = snapshot.docs.map(doc => {
        const d = doc.data();
        return {
          id: doc.id,
          ...d,
          timestamp: formatFirebaseTimestamp(d.timestamp),
          receivedAt: d.receivedAt ? formatFirebaseTimestamp(d.receivedAt) : undefined
        } as Purchase;
      });
      setPurchases(data.sort((a, b) => {
        const timeA = new Date(a.timestamp).getTime();
        const timeB = new Date(b.timestamp).getTime();
        return (isNaN(timeB) ? 0 : timeB) - (isNaN(timeA) ? 0 : timeA);
      }));
    });

    const qVendors = query(collection(db, 'vendors'));
    const unsubscribeVendors = onSnapshot(qVendors, (snapshot) => {
      const data: Vendor[] = [];
      snapshot.forEach((doc) => {
        data.push({ id: doc.id, ...doc.data() } as Vendor);
      });
      setVendors(data);
    });

    const qMaterials = query(collection(db, 'materials'));
    const unsubscribeMaterials = onSnapshot(qMaterials, (snapshot) => {
      const data: Material[] = [];
      snapshot.forEach((doc) => {
        data.push({ id: doc.id, ...doc.data() } as Material);
      });
      setMaterials(data);
    });

    return () => {
      unsubscribePurchases();
      unsubscribeVendors();
      unsubscribeMaterials();
    };
  }, []);

  const addItem = () => {
    setFormData(prev => ({
      ...prev,
      items: [...prev.items, { materialId: '', materialName: '', quantity: 1, unitPrice: 0 }]
    }));
  };

  const removeItem = (index: number) => {
    setFormData(prev => ({
      ...prev,
      items: prev.items.filter((_, i) => i !== index)
    }));
  };

  const updateItem = (index: number, field: keyof PurchaseItem, value: any) => {
    setFormData(prev => {
      const newItems = [...prev.items];
      if (field === 'materialId') {
        const mat = materials.find(m => m.id === value);
        newItems[index] = { 
          ...newItems[index], 
          materialId: value, 
          materialName: mat?.name || '',
          unitPrice: mat?.unitPrice || 0
        };
      } else {
        newItems[index] = { ...newItems[index], [field]: value };
      }
      return { ...prev, items: newItems };
    });
  };

  const toLocalDateInput = (timestamp?: string) => {
    if (!timestamp) return '';
    const d = new Date(timestamp);
    if (isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  const findLinkedTransactions = async (purchase: Purchase) => {
    const transCol = collection(db, 'transactions');
    const byPurchaseIdSnap = await getDocs(query(transCol, where('purchaseId', '==', purchase.id)));
    const matchedDocs = [...byPurchaseIdSnap.docs];

    // Also include any legacy correction logs for this PO
    const correctionPrefix = `Purchase Order ${purchase.id}`;
    const correctionSnap = await getDocs(
      query(
        transCol,
        where('note', '>=', correctionPrefix),
        where('note', '<=', `${correctionPrefix}\uf8ff`)
      )
    );
    for (const d of correctionSnap.docs) {
      if (!matchedDocs.some(existing => existing.id === d.id)) {
        matchedDocs.push(d);
      }
    }

    // Fallback for legacy POs received before purchaseId was stored on transactions
    if (byPurchaseIdSnap.empty) {
      const legacyNote = `Purchase Order Received (${purchase.vendorName})`;
      const legacySnap = await getDocs(query(transCol, where('note', '==', legacyNote)));
      const targetIso = purchase.receivedAt || purchase.timestamp || '';
      const targetTime = targetIso ? new Date(targetIso).getTime() : NaN;
      const targetDate = targetIso.split('T')[0];
      const remainingToMatch = purchase.items.map(i => ({
        materialId: i.materialId,
        quantity: Number(i.quantity) || 0
      }));

      for (const d of legacySnap.docs) {
        const data = d.data();
        if (data.purchaseId) continue;
        const txIso = formatFirebaseTimestamp(data.timestamp);
        const txTime = new Date(txIso).getTime();
        const txDate = txIso.split('T')[0];
        const withinWindow = !isNaN(targetTime) && !isNaN(txTime)
          ? Math.abs(txTime - targetTime) < 24 * 60 * 60 * 1000
          : (!targetDate || txDate === targetDate);
        if (!withinWindow) continue;

        const matchIdx = remainingToMatch.findIndex(
          item => item.materialId === data.materialId && item.quantity === (Number(data.quantity) || 0)
        );
        if (matchIdx !== -1) {
          remainingToMatch.splice(matchIdx, 1);
          if (!matchedDocs.some(existing => existing.id === d.id)) {
            matchedDocs.push(d);
          }
        }
      }
    }

    return matchedDocs;
  };

  const handleEdit = (purchase: Purchase) => {
    setEditingPurchase(purchase);
    setFormData({
      vendorId: purchase.vendorId,
      items: purchase.items.map(item => ({ ...item })),
      note: purchase.note || '',
      receivedDate: toLocalDateInput(purchase.receivedAt || purchase.timestamp)
    });
    setShowAddForm(true);
  };

  const handleUpdate = async () => {
    if (!editingPurchase) return;
    setIsSubmitting(true);

    try {
      const normalizedItems: PurchaseItem[] = formData.items.map(item => {
        const mat = materials.find(m => m.id === item.materialId);
        return {
          materialId: item.materialId,
          materialName: item.materialName || mat?.name || 'Unknown',
          quantity: Number(item.quantity) || 0,
          unitPrice: Number(item.unitPrice) || 0
        };
      });

      const totalAmount = normalizedItems.reduce((sum, item) => sum + (item.quantity * item.unitPrice), 0);
      const vendor = vendors.find(v => v.id === formData.vendorId);
      const vendorName = vendor?.name || editingPurchase.vendorName || 'Unknown';
      const purchaseRef = doc(db, 'purchases', editingPurchase.id);

      if (editingPurchase.status === 'received') {
        const linkedTransDocs = await findLinkedTransactions(editingPurchase);

        await runTransaction(db, async (transaction) => {
          const oldMaterialIds = editingPurchase.items.map(item => item.materialId).filter(Boolean);
          const newMaterialIds = normalizedItems.map(item => item.materialId).filter(Boolean);
          const uniqueMaterialIds = Array.from(new Set([...oldMaterialIds, ...newMaterialIds]));

          const materialRefs = uniqueMaterialIds.map(id => doc(db, 'materials', id));
          const linkedTransRefs = linkedTransDocs.map(d => doc(db, 'transactions', d.id));
          const userProfileRef = doc(db, 'userProfiles', currentUser?.uid || 'unknown');

          // 1. DO ALL READS FIRST
          const [materialSnaps, purchaseSnap, linkedTransSnaps] = await Promise.all([
            Promise.all(materialRefs.map(ref => transaction.get(ref))),
            transaction.get(purchaseRef),
            Promise.all(linkedTransRefs.map(ref => transaction.get(ref))),
            transaction.get(userProfileRef)
          ]);

          // Compute net stock delta per materialId
          const stockDeltas: Record<string, number> = {};
          for (const oldItem of editingPurchase.items) {
            if (oldItem.materialId) {
              stockDeltas[oldItem.materialId] = (stockDeltas[oldItem.materialId] || 0) - (Number(oldItem.quantity) || 0);
            }
          }
          for (const newItem of normalizedItems) {
            if (newItem.materialId) {
              stockDeltas[newItem.materialId] = (stockDeltas[newItem.materialId] || 0) + (Number(newItem.quantity) || 0);
            }
          }

          const originalDateStr = toLocalDateInput(editingPurchase.receivedAt || editingPurchase.timestamp);
          const dateChanged = Boolean(formData.receivedDate && formData.receivedDate !== originalDateStr);
          const existingReceivedIso = purchaseSnap.data()?.receivedAt
            ? formatFirebaseTimestamp(purchaseSnap.data()?.receivedAt)
            : (editingPurchase.receivedAt || editingPurchase.timestamp || new Date().toISOString());
          const resolvedReceivedAt = dateChanged && formData.receivedDate
            ? new Date(`${formData.receivedDate}T12:00:00`).toISOString()
            : existingReceivedIso;
          const resolvedDateObj = new Date(resolvedReceivedAt);
          const resolvedTimestamp = isNaN(resolvedDateObj.getTime())
            ? serverTimestamp()
            : Timestamp.fromDate(resolvedDateObj);

          // 2. NOW DO ALL WRITES
          uniqueMaterialIds.forEach((matId, idx) => {
            const delta = stockDeltas[matId] || 0;
            if (delta !== 0 && materialSnaps[idx]?.exists()) {
              transaction.update(materialRefs[idx], {
                currentStock: increment(delta)
              });
            }
          });

          // Remove old stock-in transactions for this PO and write updated ones so Monthly Report stays synced
          linkedTransSnaps.forEach(snap => {
            if (snap.exists()) {
              transaction.delete(snap.ref);
            }
          });

          for (const item of normalizedItems) {
            if (!item.materialId || item.quantity <= 0) continue;
            const transRef = doc(collection(db, 'transactions'));
            transaction.set(transRef, {
              purchaseId: editingPurchase.id,
              materialId: item.materialId,
              materialName: item.materialName,
              type: 'in',
              quantity: item.quantity,
              unitPrice: item.unitPrice,
              totalAmount: item.quantity * item.unitPrice,
              timestamp: resolvedTimestamp,
              building: 'General Inventory',
              userId: currentUser?.uid || null,
              userName: currentUser?.displayName || 'System',
              note: `Purchase Order Received (${vendorName})`
            });
          }

          transaction.update(purchaseRef, {
            vendorId: formData.vendorId,
            vendorName,
            items: normalizedItems,
            totalAmount,
            note: formData.note,
            receivedAt: resolvedReceivedAt,
            updatedAt: serverTimestamp()
          });
        });
      } else {
        await updateDoc(purchaseRef, {
          vendorId: formData.vendorId,
          vendorName,
          items: normalizedItems,
          totalAmount,
          note: formData.note,
          updatedAt: serverTimestamp()
        });
      }

      setShowAddForm(false);
      setEditingPurchase(null);
      setFormData({ vendorId: '', items: [], note: '', receivedDate: '' });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `purchases/${editingPurchase.id}`);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (formData.items.length === 0) return;
    
    if (editingPurchase) {
      await handleUpdate();
      return;
    }

    setIsSubmitting(true);
    try {
      const normalizedItems: PurchaseItem[] = formData.items.map(item => {
        const mat = materials.find(m => m.id === item.materialId);
        return {
          materialId: item.materialId,
          materialName: item.materialName || mat?.name || 'Unknown',
          quantity: Number(item.quantity) || 0,
          unitPrice: Number(item.unitPrice) || 0
        };
      });
      const totalAmount = normalizedItems.reduce((sum, item) => sum + (item.quantity * item.unitPrice), 0);
      const vendor = vendors.find(v => v.id === formData.vendorId);

      await addDoc(collection(db, 'purchases'), {
        vendorId: formData.vendorId,
        vendorName: vendor?.name || 'Unknown',
        items: normalizedItems,
        totalAmount,
        status: 'pending',
        timestamp: serverTimestamp(),
        note: formData.note
      });

      setShowAddForm(false);
      setFormData({ vendorId: '', items: [], note: '', receivedDate: '' });
    } catch (error) {
      console.error("Error creating purchase:", error);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleReceive = async (purchase: Purchase) => {
    setIsSubmitting(true);
    try {
      await runTransaction(db, async (transaction) => {
        const itemsToProcess = purchase.items.filter(item => !!item.materialId && (Number(item.quantity) || 0) > 0);
        const uniqueMaterialIds = Array.from(new Set(itemsToProcess.map(item => item.materialId)));
        const materialRefs = uniqueMaterialIds.map(id => doc(db, 'materials', id));
        const purchaseRef = doc(db, 'purchases', purchase.id);
        const userProfileRef = doc(db, 'userProfiles', currentUser?.uid || 'unknown');

        // 1. DO ALL READS FIRST
        const [materialSnaps, purchaseSnap] = await Promise.all([
          Promise.all(materialRefs.map(ref => transaction.get(ref))),
          transaction.get(purchaseRef),
          transaction.get(userProfileRef)
        ]);

        if (!purchaseSnap.exists() || purchaseSnap.data().status === 'received') {
          return;
        }

        const receivedAtIso = new Date().toISOString();

        // 2. NOW DO ALL WRITES
        transaction.update(purchaseRef, { 
          status: 'received', 
          receivedAt: receivedAtIso 
        });

        // Aggregate stock increments per unique materialId
        const stockAdds: Record<string, number> = {};
        itemsToProcess.forEach(item => {
          stockAdds[item.materialId] = (stockAdds[item.materialId] || 0) + (Number(item.quantity) || 0);
        });

        uniqueMaterialIds.forEach((matId, idx) => {
          if (materialSnaps[idx]?.exists() && stockAdds[matId] > 0) {
            transaction.update(materialRefs[idx], {
              currentStock: increment(stockAdds[matId]),
              lastRestocked: receivedAtIso
            });
          }
        });

        // Create stock-in transaction for every received item so Monthly Report updates immediately
        itemsToProcess.forEach((item) => {
          const matSnapIdx = uniqueMaterialIds.indexOf(item.materialId);
          const catalogMat = matSnapIdx !== -1 && materialSnaps[matSnapIdx]?.exists()
            ? (materialSnaps[matSnapIdx].data() as Material)
            : materials.find(m => m.id === item.materialId);
          const qty = Number(item.quantity) || 0;
          const unitPrice = Number(item.unitPrice) || Number(catalogMat?.unitPrice) || 0;
          const materialName = item.materialName || catalogMat?.name || 'Unknown';

          const transRef = doc(collection(db, 'transactions'));
          transaction.set(transRef, {
            purchaseId: purchase.id,
            materialId: item.materialId,
            materialName,
            type: 'in',
            quantity: qty,
            unitPrice,
            totalAmount: qty * unitPrice,
            timestamp: serverTimestamp(),
            building: 'General Inventory',
            userId: currentUser?.uid || null,
            userName: currentUser?.displayName || 'System',
            note: `Purchase Order Received (${purchase.vendorName})`
          });
        });
      });
      setReceivingId(null);
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, `purchases/${purchase.id}/receive`);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      const target = purchases.find(p => p.id === id);
      if (target && target.status === 'received') {
        const linkedTransDocs = await findLinkedTransactions(target);

        await runTransaction(db, async (transaction) => {
          const purchaseRef = doc(db, 'purchases', id);
          const userProfileRef = doc(db, 'userProfiles', currentUser?.uid || 'unknown');
          const uniqueMaterialIds: string[] = Array.from(new Set<string>(target.items.map(i => i.materialId).filter((id): id is string => Boolean(id))));
          const materialRefs = uniqueMaterialIds.map(matId => doc(db, 'materials', matId));
          const linkedTransRefs = linkedTransDocs.map(d => doc(db, 'transactions', d.id));

          // 1. ALL READS FIRST
          const [materialSnaps, linkedTransSnaps] = await Promise.all([
            Promise.all(materialRefs.map(ref => transaction.get(ref))),
            Promise.all(linkedTransRefs.map(ref => transaction.get(ref))),
            transaction.get(purchaseRef),
            transaction.get(userProfileRef)
          ]);

          const stockDeductions: Record<string, number> = {};
          for (const item of target.items) {
            if (item.materialId) {
              stockDeductions[item.materialId] = (stockDeductions[item.materialId] || 0) + (Number(item.quantity) || 0);
            }
          }

          // 2. ALL WRITES AFTER READS
          uniqueMaterialIds.forEach((matId, idx) => {
            const deduction = stockDeductions[matId] || 0;
            if (deduction > 0 && materialSnaps[idx]?.exists()) {
              transaction.update(materialRefs[idx], {
                currentStock: increment(-deduction)
              });
            }
          });

          linkedTransSnaps.forEach(snap => {
            if (snap.exists()) {
              transaction.delete(snap.ref);
            }
          });

          transaction.delete(purchaseRef);
        });
      } else {
        await deleteDoc(doc(db, 'purchases', id));
      }
      setDeletingId(null);
    } catch (error) {
      console.error("Error deleting purchase:", error);
    }
  };

  const filteredPurchases = purchases.filter(purchase => {
    try {
      if (!purchase.timestamp || typeof purchase.timestamp !== 'string') return true;
      const parts = purchase.timestamp.split('T');
      if (parts.length === 0) return true;
      const purchaseDate = parts[0];
      if (startDate && purchaseDate < startDate) return false;
      if (endDate && purchaseDate > endDate) return false;
      return true;
    } catch (e) {
      console.warn("Invalid timestamp for purchase:", purchase.id, purchase.timestamp);
      return true; 
    }
  });

  return (
    <div className="space-y-8 pb-20">
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
        <div className="flex-1">
          <h2 className="text-3xl font-black text-gray-900 uppercase tracking-tight">Purchases</h2>
          <p className="text-gray-500 font-medium">Manage procurement and vendor orders</p>
        </div>

        <div className="flex flex-wrap items-center gap-4">
          <div className="flex items-center gap-2 bg-white px-4 py-2 rounded-xl border border-gray-100 shadow-sm">
            <span className="text-[10px] font-black text-gray-400 uppercase tracking-widest">From</span>
            <input
              type="date"
              className="bg-transparent border-none text-xs font-bold text-gray-900 focus:ring-0 outline-none"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
            />
          </div>
          <div className="flex items-center gap-2 bg-white px-4 py-2 rounded-xl border border-gray-100 shadow-sm">
            <span className="text-[10px] font-black text-gray-400 uppercase tracking-widest">To</span>
            <input
              type="date"
              className="bg-transparent border-none text-xs font-bold text-gray-900 focus:ring-0 outline-none"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
            />
          </div>
          {(startDate || endDate) && (
            <button
              onClick={() => { setStartDate(''); setEndDate(''); }}
              className="p-2 text-gray-400 hover:text-gray-900 transition-colors"
              title="Clear Filters"
            >
              <X className="w-4 h-4" />
            </button>
          )}
          <button
            onClick={() => {
              setEditingPurchase(null);
              setFormData({ vendorId: '', items: [], note: '', receivedDate: '' });
              setShowAddForm(true);
            }}
            className="flex items-center justify-center gap-3 px-8 py-4 bg-gray-900 text-white rounded-2xl font-black uppercase tracking-widest hover:bg-gray-800 transition-all shadow-xl shadow-gray-200 active:scale-95"
          >
            <Plus className="w-5 h-5" />
            Create Order
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-6">
        {filteredPurchases.map((purchase) => (
          <motion.div
            key={purchase.id}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            className="bg-white p-8 rounded-[2rem] border border-gray-100 shadow-xl shadow-gray-200/40"
          >
            <div className="flex flex-col lg:flex-row justify-between gap-6">
              <div className="flex-1">
                <div className="flex items-center justify-between gap-3 mb-4">
                  <div className="flex items-center gap-3">
                    <div className={`px-4 py-1.5 rounded-full text-[10px] font-black uppercase tracking-widest ${
                      purchase.status === 'received' ? 'bg-green-100 text-green-700' : 
                      purchase.status === 'pending' ? 'bg-amber-100 text-amber-700' : 'bg-gray-100 text-gray-700'
                    }`}>
                      {purchase.status}
                    </div>
                    <span className="text-xs font-bold text-gray-400">
                      {(() => {
                        const d = new Date(purchase.timestamp);
                        return isNaN(d.getTime()) ? 'Invalid Date' : d.toLocaleDateString();
                      })()}
                    </span>
                  </div>
                  
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => handleEdit(purchase)}
                      className="p-2 text-gray-400 hover:text-blue-500 hover:bg-blue-50 rounded-xl transition-all"
                      title="Edit Purchase Order"
                    >
                      <Pencil className="w-4 h-4" />
                    </button>
                    {deletingId === purchase.id ? (
                      <div className="flex items-center gap-2 bg-red-50 p-1 rounded-xl border border-red-100">
                        <span className="text-[10px] font-black text-red-600 uppercase tracking-widest px-2">Confirm?</span>
                        <button
                          onClick={() => handleDelete(purchase.id)}
                          className="px-3 py-1 bg-red-600 text-white text-[10px] font-black uppercase tracking-widest rounded-lg hover:bg-red-700 transition-all"
                        >
                          Delete
                        </button>
                        <button
                          onClick={() => setDeletingId(null)}
                          className="px-3 py-1 bg-gray-200 text-gray-600 text-[10px] font-black uppercase tracking-widest rounded-lg hover:bg-gray-300 transition-all"
                        >
                          No
                        </button>
                      </div>
                    ) : (
                      <button
                        onClick={() => setDeletingId(purchase.id)}
                        className="p-2 text-gray-400 hover:text-red-500 hover:bg-red-50 rounded-xl transition-all"
                        title="Delete Purchase Order"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>
                <h3 className="text-xl font-black text-gray-900 uppercase tracking-tight mb-2">{purchase.vendorName}</h3>
                <p className="text-sm font-medium text-gray-500 mb-6">{purchase.note || 'No notes added'}</p>
                
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {purchase.items.map((item, idx) => (
                    <div key={idx} className="flex items-center justify-between p-4 bg-gray-50 rounded-2xl border border-gray-100">
                      <div>
                        <p className="text-sm font-black text-gray-900">{item.materialName}</p>
                        <p className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">{item.quantity} units @ ₹{item.unitPrice}</p>
                      </div>
                      <p className="font-black text-gray-900">₹{(item.quantity * item.unitPrice).toLocaleString()}</p>
                    </div>
                  ))}
                </div>
              </div>

              <div className="lg:w-72 flex flex-col justify-between border-l border-gray-100 lg:pl-8">
                <div>
                  <p className="text-[10px] font-black text-gray-400 uppercase tracking-widest mb-1">Total Order Value</p>
                  <p className="text-4xl font-black text-gray-900 tracking-tighter">₹{purchase.totalAmount.toLocaleString()}</p>
                </div>
                
                {purchase.status === 'pending' && (
                  <div className="mt-8 space-y-3">
                    {receivingId === purchase.id ? (
                      <div className="p-5 bg-blue-50 rounded-[1.5rem] border border-blue-100 shadow-inner">
                        <p className="text-[10px] font-black text-blue-700 uppercase tracking-widest text-center mb-4">Confirm receiving inventory?</p>
                        <div className="flex gap-2">
                          <button
                            disabled={isSubmitting}
                            onClick={() => handleReceive(purchase)}
                            className="flex-1 py-3 bg-blue-600 text-white rounded-xl font-black uppercase tracking-widest text-[10px] hover:bg-blue-700 transition-all active:scale-95 disabled:opacity-50"
                          >
                            {isSubmitting ? 'Processing...' : 'Yes, Confirm'}
                          </button>
                          <button
                            disabled={isSubmitting}
                            onClick={() => setReceivingId(null)}
                            className="flex-1 py-3 bg-white text-gray-500 border border-gray-200 rounded-xl font-black uppercase tracking-widest text-[10px] hover:bg-gray-50 transition-all active:scale-95"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        onClick={() => setReceivingId(purchase.id)}
                        className="flex items-center justify-center gap-3 w-full py-4 bg-blue-600 text-white rounded-2xl font-black uppercase tracking-widest hover:bg-blue-700 transition-all shadow-lg shadow-blue-100 active:scale-95"
                      >
                        <CheckCircle className="w-5 h-5" />
                        Mark Received
                      </button>
                    )}
                  </div>
                )}
                {purchase.status === 'received' && (
                  <div className="mt-8 flex items-center gap-3 text-green-600 font-bold text-sm bg-green-50 p-4 rounded-2xl border border-green-100">
                    <CheckCircle className="w-5 h-5" />
                    Received on {(() => {
                      if (!purchase.receivedAt) return 'Unknown Date';
                      const d = new Date(purchase.receivedAt);
                      return isNaN(d.getTime()) ? 'Invalid Date' : d.toLocaleDateString();
                    })()}
                  </div>
                )}
              </div>
            </div>
          </motion.div>
        ))}

        {filteredPurchases.length === 0 && (
          <div className="text-center py-20 bg-white rounded-[3rem] border border-dashed border-gray-200">
            <ShoppingCart className="w-12 h-12 text-gray-200 mx-auto mb-4" />
            <p className="text-gray-400 font-bold uppercase tracking-widest">No purchase orders found</p>
          </div>
        )}
      </div>

      <AnimatePresence>
        {showAddForm && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-6">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => {
                setShowAddForm(false);
                setEditingPurchase(null);
                setFormData({ vendorId: '', items: [], note: '', receivedDate: '' });
              }}
              className="absolute inset-0 bg-gray-900/60 backdrop-blur-xl"
            />
            <motion.div 
              initial={{ y: 40, opacity: 0, scale: 0.9 }}
              animate={{ y: 0, opacity: 1, scale: 1 }}
              exit={{ y: 40, opacity: 0, scale: 0.9 }}
              className="bg-white rounded-[2.5rem] p-10 max-w-2xl w-full shadow-[0_32px_64px_-16px_rgba(0,0,0,0.3)] relative border border-gray-100 overflow-y-auto max-h-[90vh]"
            >
              <button 
                onClick={() => {
                  setShowAddForm(false);
                  setEditingPurchase(null);
                  setFormData({ vendorId: '', items: [], note: '', receivedDate: '' });
                }}
                className="absolute right-8 top-8 p-3 hover:bg-gray-100 rounded-2xl text-gray-400 transition-all"
              >
                <X className="w-5 h-5" />
              </button>

              <div className="mb-8">
                <h3 className="text-2xl font-black text-gray-900 uppercase tracking-tight leading-none">
                  {editingPurchase ? 'Edit Purchase Order' : 'New Purchase Order'}
                </h3>
                <p className="text-xs font-bold text-gray-400 mt-2 uppercase tracking-widest">
                  {editingPurchase ? 'Modify order details and reconcile stock & monthly report' : 'Create a record for incoming supplies'}
                </p>
              </div>

              <form onSubmit={handleSubmit} className="space-y-8">
                <div className={`grid grid-cols-1 ${editingPurchase?.status === 'received' ? 'md:grid-cols-2' : ''} gap-4`}>
                  <div className="space-y-2">
                    <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest px-1">Vendor</label>
                    <select
                      required
                      className="w-full px-6 py-4 bg-gray-50 border-none rounded-2xl font-bold text-gray-900 focus:ring-2 focus:ring-blue-500 outline-none cursor-pointer shadow-inner appearance-none"
                      value={formData.vendorId}
                      onChange={(e) => setFormData(prev => ({ ...prev, vendorId: e.target.value }))}
                    >
                      <option value="">Select Vendor...</option>
                      {vendors.map(v => (
                        <option key={v.id} value={v.id}>{v.name}</option>
                      ))}
                    </select>
                  </div>

                  {editingPurchase?.status === 'received' && (
                    <div className="space-y-2">
                      <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest px-1">Received Date</label>
                      <input
                        type="date"
                        required
                        className="w-full px-6 py-4 bg-gray-50 border-none rounded-2xl font-bold text-gray-900 focus:ring-2 focus:ring-blue-500 outline-none cursor-pointer shadow-inner"
                        value={formData.receivedDate}
                        onChange={(e) => setFormData(prev => ({ ...prev, receivedDate: e.target.value }))}
                      />
                    </div>
                  )}
                </div>

                <div className="space-y-4">
                  <div className="flex items-center justify-between px-1">
                    <label className="text-[10px] font-black text-gray-400 uppercase tracking-widest">Order Items</label>
                    <div className="flex gap-4">
                      <button
                        type="button"
                        onClick={() => {
                          setShowAddForm(false);
                          window.location.hash = 'inventory'; // Simple way to suggest going to inventory
                        }}
                        className="text-[10px] font-black text-gray-400 uppercase tracking-widest flex items-center gap-1 hover:text-gray-600"
                      >
                        <Plus className="w-3 h-3" /> New Material
                      </button>
                      <button
                        type="button"
                        onClick={addItem}
                        className="text-[10px] font-black text-blue-600 uppercase tracking-widest flex items-center gap-1 hover:text-blue-700"
                      >
                        <Plus className="w-3 h-3" /> Add to Order
                      </button>
                    </div>
                  </div>
                  
                  <div className="space-y-4">
                    <div className="grid grid-cols-12 gap-4 px-4 text-[10px] font-black text-gray-400 uppercase tracking-widest hidden md:grid">
                      <div className="col-span-4">Material</div>
                      <div className="col-span-2">Quantity</div>
                      <div className="col-span-2">Price</div>
                      <div className="col-span-3">Subtotal</div>
                      <div className="col-span-1"></div>
                    </div>
                    {formData.items.map((item, idx) => (
                      <div key={idx} className="grid grid-cols-1 md:grid-cols-12 gap-4 p-4 bg-gray-50 rounded-2xl border border-gray-100 relative group">
                        <div className="md:col-span-4">
                          <select
                            required
                            className="w-full bg-white border-none rounded-xl px-4 py-3 text-sm font-bold text-gray-900 shadow-sm"
                            value={item.materialId}
                            onChange={(e) => updateItem(idx, 'materialId', e.target.value)}
                          >
                            <option value="">Select Material...</option>
                            {materials
                              .filter(m => !formData.vendorId || m.vendorId === formData.vendorId || m.id === item.materialId)
                              .map(m => (
                                <option key={m.id} value={m.id}>
                                  {m.name} ({m.currentStock} {m.unit}) {m.vendorName ? `— ${m.vendorName}` : ''}
                                </option>
                              ))}
                          </select>
                        </div>
                        <div className="md:col-span-2">
                          <input
                            type="number"
                            required
                            min="1"
                            placeholder="Qty"
                            className="w-full bg-white border-none rounded-xl px-4 py-3 text-sm font-bold text-gray-900 shadow-sm"
                            value={item.quantity}
                            onChange={(e) => updateItem(idx, 'quantity', Number(e.target.value))}
                          />
                        </div>
                        <div className="md:col-span-2">
                          <input
                            type="number"
                            required
                            min="0"
                            step="0.01"
                            placeholder="Price"
                            className="w-full bg-white border-none rounded-xl px-4 py-3 text-sm font-bold text-gray-900 shadow-sm"
                            value={item.unitPrice}
                            onChange={(e) => updateItem(idx, 'unitPrice', Number(e.target.value))}
                          />
                        </div>
                        <div className="md:col-span-3 flex items-center px-2">
                          <div className="w-full text-right bg-white/50 px-4 py-2 rounded-xl border border-gray-100 shadow-sm">
                            <span className="text-[9px] font-black text-gray-400 uppercase tracking-widest block md:inline md:mr-2">Item Total:</span>
                            <span className="text-sm font-black text-blue-600">₹{(item.quantity * item.unitPrice).toLocaleString()}</span>
                          </div>
                        </div>
                        <div className="md:col-span-1 flex items-center justify-center">
                          <button
                            type="button"
                            onClick={() => removeItem(idx)}
                            className="p-2 text-red-500 hover:bg-red-50 rounded-lg transition-colors"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    ))}
                    {formData.items.length === 0 && (
                      <p className="text-center py-8 text-gray-400 text-xs font-bold uppercase tracking-widest border border-dashed border-gray-200 rounded-2xl">
                        Add items to your order
                      </p>
                    )}
                  </div>
                </div>

                {formData.items.length > 0 && (
                  <div className="flex justify-end items-center gap-4 px-8 py-6 bg-gray-900 rounded-[2rem] text-white">
                    <p className="text-[10px] font-black uppercase tracking-[0.2em] opacity-60">Total Order Value</p>
                    <p className="text-3xl font-black tracking-tighter">
                      ₹{formData.items.reduce((sum, item) => sum + (item.quantity * item.unitPrice), 0).toLocaleString()}
                    </p>
                  </div>
                )}

                <div className="space-y-2">
                  <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest px-1">Notes</label>
                  <textarea
                    rows={2}
                    className="w-full px-6 py-4 bg-gray-50 border-none rounded-2xl font-bold text-gray-900 focus:ring-2 focus:ring-blue-500 outline-none transition-all shadow-inner resize-none"
                    placeholder="Any specific instructions or details..."
                    value={formData.note}
                    onChange={(e) => setFormData(prev => ({ ...prev, note: e.target.value }))}
                  />
                </div>

                <div className="pt-4">
                  <button
                    disabled={isSubmitting || formData.items.length === 0}
                    type="submit"
                    className="w-full py-5 bg-gray-900 text-white rounded-[1.5rem] font-black uppercase tracking-widest hover:bg-gray-800 transition-all shadow-xl shadow-gray-200 flex items-center justify-center gap-3 active:scale-95 disabled:opacity-50"
                  >
                    <Save className="w-5 h-5" />
                    {isSubmitting ? (editingPurchase ? 'Updating...' : 'Creating...') : (editingPurchase ? 'Update Purchase Order' : 'Create Purchase Order')}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowAddForm(false);
                      setEditingPurchase(null);
                      setFormData({ vendorId: '', items: [], note: '', receivedDate: '' });
                    }}
                    className="w-full mt-4 py-4 text-[10px] font-black text-gray-400 uppercase tracking-widest hover:text-gray-600 transition-colors"
                  >
                    Cancel and Close
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}
